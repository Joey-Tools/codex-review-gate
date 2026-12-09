import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  runV2GateCli,
} from "../packages/action/src/v2/gate-runtime.mjs";
import {
  ACTIONS_BOT,
  BASE,
  CODEX_BOT,
  CODEX_BOT_DATABASE_ID,
  HEAD,
  HUMAN,
  NEXT_HEAD,
  OLD_HEAD,
  PR,
  REPOSITORY,
  REPO_ID,
  approvedReview,
  baseRefChangedEvent,
  baseRefForcePushedEvent,
  canonicalRequestBody,
  cleanIssueComment,
  createGitHubMock,
  deletedCommentEvent,
  failingBodyResponse,
  findingIssueComment,
  findingReview,
  genericComment,
  hasRequestReactionGraphQlCall,
  hasRequestReactionRestRead,
  issueCommentEditGraphQlNode,
  jsonResponse,
  nativeStack,
  ordinaryRequest,
  pullRequestEvent,
  reaction,
  requestReactionGraphQlCalls,
  reviewThread,
  runGate,
  runtimeEnvironment,
  snapshot,
  verifierSelfRun,
  workflowRequest,
} from "./support/v2-gate-runtime-fixtures.mjs";

test("a cross-request +1 tied with the selected clean cannot settle older eyes", async (context) => {
  const generationA = workflowRequest();
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const github = createGitHubMock({
    issueComments: [generationA, generationB],
    reactionsByCommentId: new Map([
      ["101", [
        reaction({ id: 521, created_at: "2026-08-25T08:01:00Z" }),
        reaction({ id: 522, content: "eyes", created_at: "2026-08-25T08:02:30Z" }),
        reaction({ id: 523, created_at: "2026-08-25T08:03:00Z" }),
      ]],
      ["102", [reaction({ id: 524, created_at: "2026-08-25T08:03:00Z" })]],
    ]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "cross-request-plus-one-tied-with-clean",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.match(result.report.reason, /review is still in progress/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("the only canonical request at the base epoch cannot gain authority from its own +1", async (context) => {
  const epoch = baseRefChangedEvent();
  const request = workflowRequest({
    created_at: epoch.createdAt,
    updated_at: epoch.createdAt,
  });
  const github = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [request],
    reactionsByCommentId: new Map([["101", [reaction({
      id: 512,
      created_at: "2026-08-25T08:06:00Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "only-canonical-request-at-base-epoch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.match(result.report.reason, /No complete Codex terminal result is bound to the current head/u);
  assert.match(result.nextAction, /trusted, unedited top-level Codex terminal clean.*exact current PR head/u);
  assert.equal(
    hasRequestReactionGraphQlCall(github, 101),
    true,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("after a base epoch an exact-head clean stands independently of later request gaps", async (context) => {
  const epoch = baseRefChangedEvent();
  const generation = workflowRequest({
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const lateTerminalClean = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:15:00Z",
    updated_at: "2026-08-25T08:15:00Z",
  });
  const lateCleanGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generation, lateTerminalClean],
  });
  const lateCleanEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-unattributed-terminal-clean",
  });
  const { result: lateClean } = await runGate(lateCleanEnvironment, lateCleanGitHub);
  assert.equal(lateClean.report.gateOutcome, "success", lateClean.report.reason);
  assert.equal(lateClean.report.recoveryCode, "none");
  assert.equal(lateCleanGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const findingGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [
      findingIssueComment(HEAD, {
        created_at: "2026-08-25T08:06:00Z",
        updated_at: "2026-08-25T08:06:00Z",
      }),
      generation,
      lateTerminalClean,
    ],
  });
  const findingEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-late-clean-cannot-resolve-finding",
  });
  const { result: finding } = await runGate(findingEnvironment, findingGitHub);
  assert.equal(finding.report.gateOutcome, "failure");
  assert.equal(finding.report.counts.unresolved, 1);
  assert.equal(finding.report.counts.resolved, 0);
  assert.equal(findingGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const reactionGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generation],
    reactionsByCommentId: new Map([[String(generation.id), [reaction({
      created_at: "2026-08-25T08:15:00Z",
    })]]]),
  });
  const reactionEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-direct-reaction-recovered",
  });
  const { result: recovered } = await runGate(reactionEnvironment, reactionGitHub);
  assert.equal(recovered.report.gateOutcome, "success");
  assert.match(recovered.report.reason, /request-reaction/u);

  const nextGeneration = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:12:00Z",
    updated_at: "2026-08-25T08:12:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const firstGenerationTerminal = cleanIssueComment(HEAD, {
    id: 203,
    created_at: "2026-08-25T08:11:00Z",
    updated_at: "2026-08-25T08:11:00Z",
  });
  const providerGapAfterEpochGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generation, firstGenerationTerminal, nextGeneration],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 503,
      created_at: "2026-08-25T08:15:00Z",
    })]]]),
  });
  const providerGapAfterEpochEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-provider-terminal-cannot-close-first-gap",
  });
  const { result: providerGapAfterEpoch } = await runGate(
    providerGapAfterEpochEnvironment,
    providerGapAfterEpochGitHub,
  );
  assert.equal(providerGapAfterEpoch.exitCode, 0, providerGapAfterEpoch.report.reason);
  assert.equal(providerGapAfterEpoch.report.gateOutcome, "success");
  assert.equal(providerGapAfterEpoch.report.recoveryCode, "none");
  assert.equal(providerGapAfterEpochGitHub.calls.some(({ path, body }) =>
    path.includes("/reactions") ||
    String(body?.query || "").includes("CodexReviewGateReaction")
  ), false, "a post-epoch head clean does not need request-liveness reads");

  const directChainAfterEpochGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generation, firstGenerationTerminal, nextGeneration],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 504, created_at: "2026-08-25T08:11:30Z" })]],
      ["102", [reaction({ id: 505, created_at: "2026-08-25T08:15:00Z" })]],
    ]),
  });
  const directChainAfterEpochEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-all-generations-directly-closed",
  });
  const { result: directChainAfterEpoch } = await runGate(
    directChainAfterEpochEnvironment,
    directChainAfterEpochGitHub,
  );
  assert.equal(directChainAfterEpoch.exitCode, 0);
  assert.equal(directChainAfterEpoch.report.gateOutcome, "success");
  assert.match(directChainAfterEpoch.report.reason, /issue-comment 203/u);
  assert.equal(directChainAfterEpochGitHub.calls.some(({ path, body }) =>
    path.includes("/reactions") ||
    String(body?.query || "").includes("CodexReviewGateReaction")
  ), false);

  const ordinaryBoundary = ordinaryRequest({
    id: 102,
    created_at: "2026-08-25T08:12:00Z",
    updated_at: "2026-08-25T08:12:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const crossedBoundaryGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generation, ordinaryBoundary],
    reactionsByCommentId: new Map([[String(generation.id), [reaction({
      id: 502,
      created_at: "2026-08-25T08:15:00Z",
    })]]]),
  });
  const crossedBoundaryEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-direct-reaction-after-ordinary-boundary",
  });
  const { result: crossedBoundary } = await runGate(
    crossedBoundaryEnvironment,
    crossedBoundaryGitHub,
  );
  assert.equal(crossedBoundary.report.gateOutcome, "success", crossedBoundary.report.reason);
  assert.equal(crossedBoundary.report.recoveryCode, "none");
});

test("same-head old-base requests remain physical after a base epoch without positive authority", async (context) => {
  const epoch = baseRefChangedEvent();
  const generationA = workflowRequest({
    id: 101,
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const oldBaseGeneration = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, {
      baseSha: OLD_HEAD,
      baseRef: "release",
      baseRepositoryId: "999",
      runId: "124",
    }),
    created_at: "2026-08-25T08:12:00Z",
    updated_at: "2026-08-25T08:12:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const generationC = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "125" }),
    created_at: "2026-08-25T08:14:00Z",
    updated_at: "2026-08-25T08:14:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });

  const unclosedGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generationA, oldBaseGeneration, generationC],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 560, created_at: "2026-08-25T08:11:00Z" })]],
      ["103", [reaction({ id: 562, created_at: "2026-08-25T08:15:00Z" })]],
    ]),
  });
  const unclosedEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-old-base-physical-gap",
  });
  const { result: unclosed } = await runGate(unclosedEnvironment, unclosedGitHub);
  assert.equal(unclosed.exitCode, 1);
  assert.equal(unclosed.report.gateOutcome, "pending");
  assert.equal(unclosed.report.recoveryCode, "request_clean_generation");
  assert.match(unclosed.report.reason, /earlier request 102.*newer request 103/iu);
  assert.equal(
    hasRequestReactionGraphQlCall(unclosedGitHub, 102),
    true,
    "the authorized same-head old-base request needs a complete reaction inventory",
  );

  const historicalClosureGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generationA, oldBaseGeneration, generationC],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 560, created_at: "2026-08-25T08:11:00Z" })]],
      ["102", [reaction({ id: 561, created_at: "2026-08-25T08:13:00Z" })]],
      ["103", [reaction({ id: 562, created_at: "2026-08-25T08:15:00Z" })]],
    ]),
  });
  const historicalClosureEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-old-base-historical-closure",
  });
  const { result: historicalClosure } = await runGate(
    historicalClosureEnvironment,
    historicalClosureGitHub,
  );
  assert.equal(historicalClosure.exitCode, 0);
  assert.equal(historicalClosure.report.gateOutcome, "success");
  assert.match(historicalClosure.report.reason, /request-reaction 562/u);

  const lateHistoricalEyesGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generationA, oldBaseGeneration, generationC],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 560, created_at: "2026-08-25T08:11:00Z" })]],
      ["102", [
        reaction({ id: 561, created_at: "2026-08-25T08:13:00Z" }),
        reaction({
          id: 563,
          content: "eyes",
          created_at: "2026-08-25T08:16:00Z",
        }),
      ]],
      ["103", [reaction({ id: 562, created_at: "2026-08-25T08:15:00Z" })]],
    ]),
  });
  const lateHistoricalEyesEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-old-base-late-eyes",
  });
  const { result: lateHistoricalEyes } = await runGate(
    lateHistoricalEyesEnvironment,
    lateHistoricalEyesGitHub,
  );
  assert.equal(lateHistoricalEyes.exitCode, 1);
  assert.equal(lateHistoricalEyes.report.gateOutcome, "pending");
  assert.equal(lateHistoricalEyes.report.recoveryCode, "wait_provider");
  assert.match(lateHistoricalEyes.report.reason, /review is still in progress/u);
  assert.equal(
    lateHistoricalEyesGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );

  const noAuthorityGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generationA, oldBaseGeneration],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 560, created_at: "2026-08-25T08:11:00Z" })]],
      ["102", [reaction({ id: 561, created_at: "2026-08-25T08:13:00Z" })]],
    ]),
  });
  const noAuthorityEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-old-base-no-positive-authority",
  });
  const { result: noAuthority } = await runGate(noAuthorityEnvironment, noAuthorityGitHub);
  assert.equal(noAuthority.exitCode, 1);
  assert.equal(noAuthority.report.gateOutcome, "pending");
  assert.equal(noAuthority.report.recoveryCode, "request_clean_generation");
  assert.equal(noAuthority.report.requiresReplacementPr, false);
  assert.equal(noAuthorityGitHub.statusWrites.some(({ state }) => state === "success"), false);
});

test("same-head stale-base requests preserve a physical gap without a base epoch", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const staleBaseGeneration = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, {
      baseSha: OLD_HEAD,
      baseRef: "release",
      baseRepositoryId: "999",
      runId: "124",
    }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const generationC = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "125" }),
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const github = createGitHubMock({
    issueComments: [generationA, staleBaseGeneration, generationC],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 520, created_at: "2026-08-25T08:01:00Z" })]],
      ["103", [reaction({ id: 522, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "no-epoch-stale-base-physical-gap",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "request_clean_generation");
  assert.match(result.report.reason, /earlier request 102.*newer request 103/iu);
  assert.equal(
    hasRequestReactionGraphQlCall(github, 102),
    true,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a stale base-bound workflow marker cannot veto or replace direct current-head clean", async (context) => {
  const request = workflowRequest({
    body: canonicalRequestBody(HEAD, { baseSha: OLD_HEAD }),
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const github = createGitHubMock({
    issueComments: [
      request,
      cleanIssueComment(HEAD, {
        created_at: "2026-08-25T08:15:00Z",
        updated_at: "2026-08-25T08:15:00Z",
      }),
    ],
  });
  const environment = runtimeEnvironment(context, { suffix: "marker-base-mismatch" });
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(hasRequestReactionGraphQlCall(github, request.id), false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);

  const noCleanGitHub = createGitHubMock({ issueComments: [request] });
  const noCleanEnvironment = runtimeEnvironment(context, {
    suffix: "marker-base-mismatch-without-direct-clean",
  });
  const { result: noClean } = await runGate(noCleanEnvironment, noCleanGitHub);
  assert.equal(noClean.report.gateOutcome, "pending");
  assert.equal(noCleanGitHub.statusWrites.some(({ state }) => state === "success"), false);
});

test("a base epoch change between complete reads cannot publish success", async (context) => {
  const request = ordinaryRequest();
  const clean = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const epoch = baseRefChangedEvent();
  const github = createGitHubMock({
    issueComments: [request, clean],
    baseEpochSequence: [null, null, epoch, epoch],
  });
  const environment = runtimeEnvironment(context, { suffix: "base-epoch-snapshot-change" });
  const { result } = await runGate(environment, github, { stabilityWindowMs: 3 });
  assert.notEqual(result.report.gateOutcome, "success");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a base epoch observed in a failed snapshot must reappear or advance before stability recovers", async (context) => {
  const epochE = baseRefChangedEvent({
    id: "BRE_failed_snapshot_E",
    createdAt: "2026-08-25T07:00:00Z",
  });
  const epochF = baseRefForcePushedEvent({
    id: "BRFPE_failed_snapshot_F",
    createdAt: "2026-08-25T07:30:00Z",
  });
  for (const [suffix, baseEpochSequence, shouldSucceed] of [
    ["missing", [epochE, null, null], false],
    ["reappears", [epochE, null, epochE, epochE], true],
    ["strictly-newer", [epochE, epochF, epochF], true],
    ["older-then-reappears", [epochF, epochE, epochF, epochF], true],
  ]) {
    let reviewReads = 0;
    const github = createGitHubMock({
      issueComments: [workflowRequest()],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      baseEpochSequence,
      requestInterceptor: ({ method, path }) => {
        if (
          method === "GET" &&
          path === `/repos/${REPOSITORY}/pulls/${PR}/reviews` &&
          reviewReads++ === 0
        ) {
          return jsonResponse({ message: "synthetic sibling carrier failure" }, 502);
        }
        return undefined;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `failed-snapshot-base-epoch-${suffix}`,
    });

    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 8,
    });

    if (shouldSucceed) {
      assert.equal(result.exitCode, 0, suffix);
      assert.equal(result.report.executionHealth, "healthy", suffix);
      assert.equal(result.report.gateOutcome, "success", suffix);
      assert.equal(result.report.recoveryCode, "none", suffix);
    } else {
      assert.equal(result.exitCode, 1, suffix);
      assert.equal(result.report.executionHealth, "unhealthy", suffix);
      assert.equal(result.report.gateOutcome, "pending", suffix);
      assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
      assert.match(
        result.report.reason,
        /base-epoch (?:filteredCount decreased|event .*disappeared)/iu,
        suffix,
      );
      assert.equal(
        github.statusWrites.some(({ state }) => state === "success"),
        false,
        suffix,
      );
    }
  }
});

test("base-epoch identity conflicts permanently poison the run", async (context) => {
  const epoch = baseRefChangedEvent({
    id: "BRE_failed_snapshot_changed",
    createdAt: "2026-08-25T07:00:00Z",
  });
  const changed = {
    ...epoch,
    currentRefName: "conflicting-base-ref",
  };
  const ambiguous = baseRefForcePushedEvent({
    id: "BRFPE_failed_snapshot_ambiguous",
    createdAt: epoch.createdAt,
  });
  for (const [suffix, conflict, expectedReason] of [
    ["fingerprint-change", changed,
      /previously observed base-epoch event BRE_failed_snapshot_changed changed/iu],
    ["ambiguous-order", ambiguous,
      /base-epoch events .* have ambiguous ordering/iu],
  ]) {
    let reviewReads = 0;
    const github = createGitHubMock({
      issueComments: [workflowRequest()],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      baseEpochSequence: [epoch, conflict, epoch, epoch],
      requestInterceptor: ({ method, path }) => {
        if (
          method === "GET" &&
          path === `/repos/${REPOSITORY}/pulls/${PR}/reviews` &&
          reviewReads++ === 0
        ) {
          return jsonResponse({ message: "synthetic sibling carrier failure" }, 502);
        }
        return undefined;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `failed-snapshot-base-epoch-${suffix}`,
    });

    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 6,
    });

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.match(result.report.reason, expectedReason, suffix);
    assert.equal(
      github.statusWrites.some(({ state }) => state === "success"),
      false,
      suffix,
    );
  }
});

test("a deleted-comment inventory change can stabilize only as pending", async (context) => {
  for (const [suffix, deletedCommentAuthor] of [
    ["user", { __typename: "User", login: HUMAN.login }],
    ["github-actions", { __typename: "Bot", login: ACTIONS_BOT.login }],
  ]) {
    const deleted = deletedCommentEvent({
      id: `CDE_dynamic_${suffix}`,
      deletedCommentAuthor,
    });
    const github = createGitHubMock({
      issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
      deletedCommentEventSnapshots: [[], [deleted], [deleted], [deleted]],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `deleted-comment-snapshot-change-${suffix}`,
    });
    const { result, sleeps } = await runGate(environment, github, {
      stabilityWindowMs: 4,
    });
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "request_clean_generation", suffix);
    assert.match(
      result.report.reason,
      new RegExp(`Deleted comment event CDE_dynamic_${suffix}.*may hide`, "iu"),
      suffix,
    );
    assert.deepEqual(sleeps, [1], suffix);
    assert.equal(
      github.statusWrites.some(({ state }) => state === "success"),
      false,
      suffix,
    );
  }
});

test("a pre-epoch deletion does not force replacement after a new request-bound clean", async (context) => {
  const epoch = baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" });
  const generation = workflowRequest({
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const github = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generation],
    reviews: [findingReview(HEAD, {
      id: 401,
      submitted_at: "2026-08-25T08:11:00Z",
    })],
    reactionsByCommentId: new Map([["101", [reaction({
      id: 531,
      created_at: "2026-08-25T08:12:00Z",
    })]]]),
    deletedCommentEvents: [deletedCommentEvent({
      id: "CDE_pre_epoch",
      createdAt: "2026-08-25T07:00:00Z",
    })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pre-epoch-deletion-does-not-force-replacement",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.equal(result.report.counts.unresolved, 1);
  assert.equal(result.report.requiresReplacementPr, false);
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /Fix the unresolved Codex findings/u);
  assert.match(summary, /request a new review generation/iu);
  assert.doesNotMatch(summary, /replacement PR/iu);
});

test("a temporarily missing deleted-comment identity can recover in a complete stable inventory", async (context) => {
  const deleted = deletedCommentEvent({
    id: "CDE_restored_A",
    createdAt: "2026-08-25T07:00:00Z",
  });
  const replacement = deletedCommentEvent({
    id: "CDE_restored_B",
    createdAt: "2026-08-25T07:01:00Z",
  });
  const github = createGitHubMock({
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T07:30:00Z" }),
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentEventSnapshots: [
      [deleted],
      [replacement],
      [deleted, replacement],
      [deleted, replacement],
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "deleted-comment-restored-stable-inventory",
  });

  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 6,
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
});

test("a continuously missing deleted-comment identity prevents a stable snapshot", async (context) => {
  const deleted = deletedCommentEvent({
    id: "CDE_irreversible",
    createdAt: "2026-08-25T07:00:00Z",
  });
  const replacement = deletedCommentEvent({
    id: "CDE_replacement",
    createdAt: "2026-08-25T07:01:00Z",
  });
  const github = createGitHubMock({
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T07:30:00Z" }),
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentEventSnapshots: [
      [deleted],
      [replacement],
      [replacement],
      [replacement],
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "deleted-comment-cannot-disappear",
  });
  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /CDE_irreversible.*disappeared/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a changed fingerprint for the same deleted-comment identity permanently poisons the run", async (context) => {
  const deleted = deletedCommentEvent({
    id: "CDE_changed_fingerprint",
    createdAt: "2026-08-25T07:00:00Z",
  });
  const changed = {
    ...deleted,
    actor: { __typename: "User", login: "conflicting-actor" },
  };
  const github = createGitHubMock({
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T07:30:00Z" }),
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentEventSnapshots: [
      [deleted],
      [changed],
      [deleted],
      [deleted],
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "deleted-comment-fingerprint-change-poison",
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
    /deleted-comment (?:event CDE_changed_fingerprint actor|event CDE_changed_fingerprint changed)/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a deleted event seen before a later pagination failure remains latched", async (context) => {
  const first = deletedCommentEvent({ id: "CDE_partial_page_1" });
  const second = deletedCommentEvent({
    id: "CDE_partial_page_2",
    createdAt: "2026-08-25T08:03:00Z",
  });
  const replacement = deletedCommentEvent({
    id: "CDE_partial_page_replacement",
    createdAt: "2026-08-25T08:04:00Z",
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    deletedCommentEventSnapshots: [
      [first, second],
      [first, replacement],
      [first, replacement],
      [first, replacement],
    ],
    deletedCommentPageSize: 1,
    deletedCommentResponseMutator: (response, { cursor, snapshotIndex }) => {
      if (snapshotIndex !== 0 || cursor !== "deleted-comment:1") return response;
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.timelineItems;
      connection.pageInfo = {
        hasNextPage: true,
        endCursor: null,
      };
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "partial-deleted-comment-page-latch",
  });
  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /CDE_partial_page_2.*disappeared/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an incomplete deleted-comment page permanently latches its observed inventory lower bound", async (context) => {
  const first = deletedCommentEvent({ id: "CDE_count_floor_1" });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    deletedCommentEventSnapshots: [[first], [first], [first]],
    deletedCommentPageSize: 1,
    deletedCommentResponseMutator: (response, { cursor, snapshotIndex }) => {
      if (snapshotIndex !== 0 || cursor !== null) return response;
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.timelineItems;
      connection.totalCount = 2;
      connection.filteredCount = 2;
      connection.pageInfo = {
        hasNextPage: true,
        endCursor: "deleted-comment:1",
      };
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "partial-deleted-comment-count-floor",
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
    /deleted-comment inventory lower bound decreased from 2 to 1/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a later deletion page latches its consumed-plus-remaining inventory lower bound", async (context) => {
  const first = deletedCommentEvent({ id: "CDE_later_floor_1" });
  const second = deletedCommentEvent({
    id: "CDE_later_floor_2",
    createdAt: "2026-08-25T08:03:00Z",
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    deletedCommentEventSnapshots: [
      [first, second],
      [first, second],
      [first, second],
      [first, second],
    ],
    deletedCommentPageSize: 1,
    deletedCommentResponseMutator: (response, { cursor, snapshotIndex }) => {
      if (snapshotIndex !== 0 || cursor !== "deleted-comment:1") return response;
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.timelineItems;
      connection.totalCount = 3;
      connection.filteredCount = 2;
      connection.pageInfo = {
        hasNextPage: true,
        endCursor: "deleted-comment:2",
      };
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "later-page-deleted-comment-count-floor",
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
    /deleted-comment inventory lower bound decreased from 3 to 2/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an identity-less malformed deleted event cannot be forgotten when its count drops", async (context) => {
  const malformed = deletedCommentEvent({ id: null });
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentEventSnapshots: [[malformed], [], [], []],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "malformed-deleted-event-cannot-disappear",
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
    /deleted-comment inventory lower bound decreased from 1 to 0/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("deleted-comment ordering is stable for distinct locale-equivalent IDs", async (context) => {
  const composed = deletedCommentEvent({ id: "é" });
  const decomposed = deletedCommentEvent({ id: "e\u0301" });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    deletedCommentEventSnapshots: [
      [composed, decomposed],
      [decomposed, composed],
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "deleted-comment-strict-id-order",
  });
  const { result, sleeps } = await runGate(environment, github, {
    stabilityWindowMs: 1,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.deepEqual(sleeps, []);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("deleted-comment GraphQL pagination preserves a second-page boundary", async (context) => {
  const old = deletedCommentEvent({
    id: "CDE_old",
    createdAt: "2026-08-25T07:00:00Z",
  });
  const late = deletedCommentEvent({
    id: "CDE_late",
    createdAt: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction({
      id: 530,
      created_at: "2026-08-25T08:01:00Z",
    })]]]),
    deletedCommentEvents: [old, late],
    deletedCommentPageSize: 1,
  });
  const environment = runtimeEnvironment(context, {
    suffix: "deleted-comment-second-page",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "request_clean_generation");
  assert.match(result.report.reason, /deleted:CDE_late/iu);
  const calls = github.calls.filter(({ path, body }) =>
    path === "/graphql" && body?.query?.includes("CodexReviewGateDeletedComments")
  );
  assert.equal(calls.every(({ body }) => body.query.includes("totalCount")), true);
  assert.deepEqual(calls.map(({ body }) => body.variables.cursor), [
    null,
    "deleted-comment:1",
    null,
    "deleted-comment:1",
  ]);
  assert.deepEqual(calls.map(({ body }) =>
    body.variables.includeBaseEpoch === true
  ), [true, false, true, false]);
  assert.equal(calls[1].body.variables.includeBaseEpoch, undefined);
  assert.equal(calls[3].body.variables.includeBaseEpoch, undefined);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("deleted-comment inventory uses filteredCount independently of timeline totalCount", async (context) => {
  const filteredCounts = [];
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentResponseMutator: (response) => {
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.timelineItems;
      connection.totalCount = 12;
      filteredCounts.push(connection.filteredCount);
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "timeline-total-independent-from-deletions",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.deepEqual(filteredCounts, [0, 0, 0, 0]);
});

test("deleted-comment pagination consumes decreasing filteredCount with stable timeline total", async (context) => {
  const events = [
    deletedCommentEvent({ id: "CDE_filtered_1" }),
    deletedCommentEvent({ id: "CDE_filtered_2", createdAt: "2026-08-25T08:03:00Z" }),
  ];
  const observedPages = [];
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    deletedCommentEvents: events,
    deletedCommentPageSize: 1,
    deletedCommentResponseMutator: (response, { cursor }) => {
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.timelineItems;
      connection.totalCount = 12;
      observedPages.push([cursor, connection.filteredCount, connection.pageCount]);
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "deletion-filtered-count-decreases",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.deepEqual(observedPages, [
    [null, 2, 1],
    ["deleted-comment:1", 1, 1],
    [null, 2, 1],
    ["deleted-comment:1", 1, 1],
  ]);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("deleted-comment pagination rejects cross-page timeline totalCount drift", async (context) => {
  const events = [
    deletedCommentEvent({ id: "CDE_timeline_total_1" }),
    deletedCommentEvent({ id: "CDE_timeline_total_2", createdAt: "2026-08-25T08:03:00Z" }),
  ];
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    deletedCommentEvents: events,
    deletedCommentPageSize: 1,
    deletedCommentResponseMutator: (response, { cursor }) => {
      const mutated = structuredClone(response);
      mutated.data.repository.pullRequest.timelineItems.totalCount =
        cursor === null ? 12 : 13;
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "deletion-timeline-total-drift",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /timeline total count changed/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("deleted-comment pagination rejects duplicate events and cursor loops", async (context) => {
  const events = [
    deletedCommentEvent({ id: "CDE_page_1" }),
    deletedCommentEvent({ id: "CDE_page_2", createdAt: "2026-08-25T08:03:00Z" }),
    deletedCommentEvent({ id: "CDE_page_3", createdAt: "2026-08-25T08:04:00Z" }),
  ];
  const cases = [
    ["duplicate-event", (response, { cursor }) => {
      if (cursor !== "deleted-comment:1") return response;
      const mutated = structuredClone(response);
      mutated.data.repository.pullRequest.timelineItems.nodes = [structuredClone(events[0])];
      return mutated;
    }, /appeared more than once/iu],
    ["cursor-loop", (response, { cursor }) => {
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.timelineItems;
      if (cursor === null) {
        connection.pageInfo.endCursor = "deleted-comment:loop";
      } else if (cursor === "deleted-comment:loop") {
        connection.filteredCount = 2;
        connection.nodes = [structuredClone(events[1])];
        connection.pageCount = 1;
        connection.pageInfo = {
          hasNextPage: true,
          endCursor: "deleted-comment:loop",
        };
      }
      return mutated;
    }, /repeated a cursor/iu],
  ];
  for (const [suffix, mutate, expectedReason] of cases) {
    const github = createGitHubMock({
      issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
      deletedCommentEvents: events,
      deletedCommentPageSize: 1,
      deletedCommentResponseMutator: mutate,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `deleted-comment-pagination-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.match(result.report.reason, expectedReason, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("incomplete deleted-comment GraphQL connections fail closed", async (context) => {
  const cases = [
    ["total-count", (connection) => { delete connection.totalCount; }],
    ["filtered-count", (connection) => { delete connection.filteredCount; }],
    ["page-info", (connection) => { delete connection.pageInfo; }],
    ["page-info-end-cursor", (connection) => { delete connection.pageInfo.endCursor; }],
    ["nodes", (connection) => { delete connection.nodes; }],
    ["inventory-count", (connection) => { connection.filteredCount = 1; }],
    ["has-next-count", (connection) => {
      connection.totalCount = 1;
      connection.filteredCount = 1;
      connection.pageInfo.hasNextPage = false;
    }],
  ];
  for (const [suffix, mutate] of cases) {
    const github = createGitHubMock({
      issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
      deletedCommentResponseMutator: (response) => {
        const mutated = structuredClone(response);
        mutate(mutated.data.repository.pullRequest.timelineItems);
        return mutated;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `deleted-comment-${suffix}-incomplete`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.equal(result.report.retrySafe, false, suffix);
    assert.match(result.report.reason, /deleted-comment.*incomplete|inconsistent/iu, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("a one-read incomplete GraphQL history connection can recover after two complete snapshots", async (context) => {
  for (const [suffix, mutate] of [
    ["deleted", (pullRequest) => { delete pullRequest.timelineItems.totalCount; }],
    ["comments", (pullRequest) => { delete pullRequest.comments.totalCount; }],
  ]) {
    const github = createGitHubMock({
      issueComments: [workflowRequest()],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      deletedCommentResponseMutator: (response, { snapshotIndex }) => {
        if (snapshotIndex !== 0) return response;
        const mutated = structuredClone(response);
        mutate(mutated.data.repository.pullRequest);
        return mutated;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `one-read-incomplete-${suffix}-history`,
    });

    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 4,
    });

    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.recoveryCode, "none", suffix);
  }
});

test("identity-less malformed history nodes can recover to same-count complete inventories", async (context) => {
  const epoch = baseRefChangedEvent();
  const currentRequest = workflowRequest({
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const malformedDeletion = deletedCommentEvent({
    id: null,
    createdAt: "2026-08-25T07:00:00Z",
  });
  const validDeletion = deletedCommentEvent({
    id: "CDE_recovered_same_count",
    createdAt: "2026-08-25T07:00:00Z",
  });
  const cases = [
    [
      "issue-comment-node",
      createGitHubMock({
        issueComments: [workflowRequest()],
        reactionsByCommentId: new Map([["101", [reaction()]]]),
        deletedCommentResponseMutator: (response, { snapshotIndex }) => {
          if (snapshotIndex !== 0) return response;
          const mutated = structuredClone(response);
          mutated.data.repository.pullRequest.comments.nodes = [null];
          return mutated;
        },
      }),
    ],
    [
      "deleted-comment-node",
      createGitHubMock({
        baseEpoch: epoch,
        issueComments: [currentRequest],
        reactionsByCommentId: new Map([["101", [reaction({
          id: 598,
          created_at: "2026-08-25T08:11:00Z",
        })]]]),
        deletedCommentEventSnapshots: [
          [malformedDeletion],
          [validDeletion],
          [validDeletion],
          [validDeletion],
        ],
      }),
    ],
  ];

  for (const [suffix, github] of cases) {
    const environment = runtimeEnvironment(context, {
      suffix: `recover-identity-less-history-${suffix}`,
    });

    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 4,
    });

    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.recoveryCode, "none", suffix);
  }
});

test("a malformed GraphQL comment can recover when the same raw identity becomes complete", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentResponseMutator: (response, { snapshotIndex }) => {
      if (snapshotIndex !== 0) return response;
      const mutated = structuredClone(response);
      delete mutated.data.repository.pullRequest.comments.nodes[0].body;
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "raw-comment-identity-same-id-upgrade",
  });

  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
});

test("a malformed GraphQL comment raw identity cannot be replaced at the same count", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentResponseMutator: (response, { snapshotIndex }) => {
      const mutated = structuredClone(response);
      const node = mutated.data.repository.pullRequest.comments.nodes[0];
      if (snapshotIndex === 0) {
        delete node.body;
      } else {
        node.databaseId = "102";
      }
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "raw-comment-identity-same-count-replacement",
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
    /previously observed issue-comment raw identity 101 disappeared/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("malformed history nodes cannot retract schema-valid facts for the same raw identity", async (context) => {
  const oldDeletion = deletedCommentEvent({
    id: "CDE_partial_fact",
    createdAt: "2026-08-25T07:00:00Z",
  });
  const cases = [
    ["comment-body", createGitHubMock({
      issueComments: [workflowRequest()],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      deletedCommentResponseMutator: (response, { snapshotIndex }) => {
        if (snapshotIndex !== 1) return response;
        const mutated = structuredClone(response);
        const node = mutated.data.repository.pullRequest.comments.nodes[0];
        node.body = `${node.body}\nconflicting partial body`;
        delete node.createdAt;
        return mutated;
      },
    }), /issue-comment 101 body changed/iu],
    ["comment-edit-timestamp", createGitHubMock({
      issueComments: [workflowRequest()],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      deletedCommentResponseMutator: (response, { snapshotIndex }) => {
        if (snapshotIndex !== 1) return response;
        const mutated = structuredClone(response);
        const node = mutated.data.repository.pullRequest.comments.nodes[0];
        node.updatedAt = "2026-08-25T08:01:00Z";
        delete node.body;
        return mutated;
      },
    }), /issue-comment 101 updatedAt changed/iu],
    ["deleted-comment-actor", createGitHubMock({
      issueComments: [workflowRequest()],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      deletedCommentEvents: [oldDeletion],
      deletedCommentResponseMutator: (response, { snapshotIndex }) => {
        if (snapshotIndex !== 1) return response;
        const mutated = structuredClone(response);
        const node = mutated.data.repository.pullRequest.timelineItems.nodes[0];
        node.actor.login = "conflicting-actor";
        delete node.deletedCommentAuthor;
        return mutated;
      },
    }), /deleted-comment event CDE_partial_fact actor changed/iu],
  ];

  for (const [suffix, github, expectedReason] of cases) {
    const environment = runtimeEnvironment(context, {
      suffix: `partial-history-fact-${suffix}`,
    });

    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 4,
    });

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.match(result.report.reason, expectedReason, suffix);
    assert.equal(
      github.statusWrites.some(({ state }) => state === "success"),
      false,
      suffix,
    );
  }
});

test("top-level GraphQL failures permanently latch identical history identity duplicates", async (context) => {
  const oldDeletion = deletedCommentEvent({
    id: "CDE_duplicate_envelope",
    createdAt: "2026-08-25T07:00:00Z",
  });
  for (const [suffix, github, expectedReason] of [
    ["issue-comment", createGitHubMock({
      issueComments: [workflowRequest()],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      deletedCommentResponseMutator: (response, { snapshotIndex }) => {
        if (snapshotIndex !== 0) return response;
        const mutated = structuredClone(response);
        const connection = mutated.data.repository.pullRequest.comments;
        connection.nodes.push(structuredClone(connection.nodes[0]));
        mutated.errors = [{ message: "synthetic partial GraphQL failure" }];
        return mutated;
      },
    }), /issue-comment 101 appeared more than once/iu],
    ["deleted-comment", createGitHubMock({
      issueComments: [workflowRequest()],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      deletedCommentEvents: [oldDeletion],
      deletedCommentResponseMutator: (response, { snapshotIndex }) => {
        if (snapshotIndex !== 0) return response;
        const mutated = structuredClone(response);
        const connection = mutated.data.repository.pullRequest.timelineItems;
        connection.nodes.push(structuredClone(connection.nodes[0]));
        mutated.errors = [{ message: "synthetic partial GraphQL failure" }];
        return mutated;
      },
    }), /deleted-comment event CDE_duplicate_envelope appeared more than once/iu],
  ]) {
    const environment = runtimeEnvironment(context, {
      suffix: `top-level-identical-duplicate-${suffix}`,
    });

    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 4,
    });

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.match(result.report.reason, expectedReason, suffix);
    assert.equal(
      github.statusWrites.some(({ state }) => state === "success"),
      false,
      suffix,
    );
  }
});

test("run latches protect provider reviews without poisoning on unrelated human review state", async (context) => {
  const humanReview = findingReview(HEAD, {
    id: 900,
    state: "CHANGES_REQUESTED",
    body: "Human reviewer requested a change.",
    user: HUMAN,
    app: null,
    performed_via_github_app: null,
  });
  const dismissedHumanReview = {
    ...humanReview,
    state: "DISMISSED",
  };
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reviewSnapshots: [
      [humanReview],
      [dismissedHumanReview],
      [dismissedHumanReview],
      [dismissedHumanReview],
    ],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "human-review-state-outside-provider-latch",
  });

  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
});

test("review identity tombstones prevent a human review from becoming a Codex carrier", async (context) => {
  const humanReview = findingReview(HEAD, {
    id: 901,
    state: "COMMENTED",
    body: "Human review comment.",
    user: HUMAN,
    app: null,
    performed_via_github_app: null,
  });
  const providerReview = approvedReview(HEAD, { id: 901 });
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reviewSnapshots: [
      [humanReview],
      [providerReview],
      [providerReview],
      [providerReview],
    ],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "human-review-cannot-become-provider-carrier",
  });

  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /review-identity issue-comment 901 changed/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("reaction tombstones allow unrelated human or official ordinary reactions to disappear", async (context) => {
  const plusOne = reaction();
  for (const [suffix, user] of [
    ["human", HUMAN],
    ["official-ordinary", CODEX_BOT],
  ]) {
    const heart = reaction({
      id: 590,
      content: "heart",
      user,
    });
    const github = createGitHubMock({
      issueComments: [workflowRequest()],
      reactionSnapshotsByCommentId: new Map([["101", [
        [plusOne, heart],
        [plusOne],
        [plusOne],
        [plusOne],
      ]]]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `${suffix}-reaction-outside-provider-presence-latch`,
    });

    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 4,
    });

    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
  }
});

test("reaction identity tombstones prevent ordinary reactions from becoming authority", async (context) => {
  for (const [suffix, initialReaction] of [
    ["human-heart", reaction({ id: 594, content: "heart", user: HUMAN })],
    ["official-heart", reaction({ id: 594, content: "heart" })],
    ["official-plus-one", reaction({ id: 594, content: "+1" })],
  ]) {
    const laterReaction = suffix === "official-plus-one"
      ? reaction({ id: 594, content: "heart" })
      : reaction({ id: 594, content: "+1" });
    const github = createGitHubMock({
      issueComments: [workflowRequest()],
      reactionSnapshotsByCommentId: new Map([["101", [
        [reaction({ id: 501 }), initialReaction],
        [reaction({ id: 501 }), laterReaction],
        [reaction({ id: 501 }), laterReaction],
        [reaction({ id: 501 }), laterReaction],
      ]]]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `reaction-identity-transition-${suffix}`,
    });

    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 4,
    });

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.match(result.report.reason, /reaction-identity issue-comment 594 changed/iu, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("batched request reactions require exact comment and parent identities", async (context) => {
  const malformedResponses = [
    ["missing-alias-node", (response) => { response.data.comment0 = null; }],
    ["wrong-node-id", (response) => { response.data.comment0.id = "IC_test_999"; }],
    ["wrong-database-id", (response) => { response.data.comment0.databaseId = "999"; }],
    ["wrong-pull-request", (response) => {
      response.data.comment0.pullRequest.number = PR + 1;
    }],
    ["wrong-repository-id", (response) => {
      response.data.comment0.pullRequest.repository.databaseId = "999";
    }],
    ["wrong-repository-name", (response) => {
      response.data.comment0.pullRequest.repository.nameWithOwner = "other/repo";
    }],
  ];

  for (const [suffix, mutate] of malformedResponses) {
    const request = ordinaryRequest();
    const github = createGitHubMock({
      issueComments: [request],
      reactionsByCommentId: new Map([[String(request.id), [reaction({ user: HUMAN })]]]),
      reactionGraphQlResponseMutator: (response) => {
        mutate(response);
        return response;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `reaction-comment-binding-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.match(result.report.reason, /exact issue-comment, repository, and pull-request identity/iu, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    assert.equal(hasRequestReactionRestRead(github, request.id), false, suffix);
  }
});

test("batched reaction pages reject count drift and non-advancing cursors", async (context) => {
  const cases = [
    ["incomplete-count", 1, (response) => {
      response.data.comment0.reactions.totalCount = 2;
    }, /pagination was incomplete/iu],
    ["drifting-count", 2, (response, { variables }) => {
      if (variables.reactionCursor0 !== null) {
        response.data.comment0.reactions.totalCount += 1;
      }
    }, /total count changed while paging/iu],
    ["repeated-cursor", 3, (response, { variables }) => {
      if (variables.reactionCursor0 !== null) {
        response.data.comment0.reactions.pageInfo.endCursor =
          variables.reactionCursor0;
      }
    }, /pagination repeated a cursor/iu],
  ];

  for (const [suffix, reactionCount, mutate, expectedReason] of cases) {
    const request = ordinaryRequest();
    const github = createGitHubMock({
      issueComments: [request],
      reactionsByCommentId: new Map([[String(request.id), Array.from(
        { length: reactionCount },
        (_, index) => reaction({ id: 21_000 + index, user: HUMAN }),
      )]]),
      reactionGraphQlPageSize: 1,
      reactionGraphQlResponseMutator: (response, metadata) => {
        mutate(response, metadata);
        return response;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `reaction-pagination-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.match(result.report.reason, expectedReason, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    assert.equal(hasRequestReactionRestRead(github, request.id), false, suffix);
  }
});

test("nested reaction and author objects still consume the snapshot object budget", async (context) => {
  const request = ordinaryRequest();
  const github = createGitHubMock({
    issueComments: [request],
    reactionsByCommentId: new Map([[String(request.id), Array.from(
      { length: 500 },
      (_, index) => reaction({ id: 23_000 + index, user: HUMAN }),
    )]]),
    reactionGraphQlPageSize: 100,
  });
  const environment = runtimeEnvironment(context, { suffix: "reaction-nested-object-budget" });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "use_expanded_limits");
  assert.match(result.report.reason, /Evidence object soft limit exceeded.*2000/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("official reaction authors are bound to one fresh REST account read per carrier pass", async (context) => {
  const request = ordinaryRequest();
  const github = createGitHubMock({
    issueComments: [request],
    reactionsByCommentId: new Map([[String(request.id), [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, { suffix: "reaction-official-actor-binding" });
  await runGate(environment, github);

  const reactionCalls = requestReactionGraphQlCalls(github);
  const accountReads = github.calls.filter(({ method, path }) =>
    method === "GET" && path === `/users/${encodeURIComponent(CODEX_BOT.login)}`
  );
  assert.equal(reactionCalls.length, 2, "one complete inventory has opening and closing carrier passes");
  assert.equal(accountReads.length, 2, "no official actor identity is cached across fresh carrier passes");
});

test("a nonofficial GraphQL Bot typename receives no inferred provider authority", async (context) => {
  const request = ordinaryRequest();
  const github = createGitHubMock({
    issueComments: [request],
    reactionsByCommentId: new Map([[String(request.id), [reaction({
      user: { login: "review-request-app[bot]", type: "Bot" },
    })]]]),
  });
  const environment = runtimeEnvironment(context, { suffix: "reaction-nonofficial-typename" });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
  assert.equal(
    github.calls.some(({ method, path }) =>
      method === "GET" && path === `/users/${encodeURIComponent(CODEX_BOT.login)}`
    ),
    false,
    "nonofficial GraphQL actors do not trigger or inherit official account attribution",
  );
});

test("official reaction account and GraphQL actor mismatches fail closed", async (context) => {
  const cases = [
    ["rest-account-type", { id: CODEX_BOT_DATABASE_ID, login: CODEX_BOT.login, type: "User" }, null],
    ["graphql-account-id", null, (response) => {
      response.data.comment0.reactions.nodes[0].user.databaseId =
        String(CODEX_BOT_DATABASE_ID + 1);
    }],
  ];
  for (const [suffix, officialReactionAccount, mutate] of cases) {
    const request = ordinaryRequest();
    const github = createGitHubMock({
      issueComments: [request],
      reactionsByCommentId: new Map([[String(request.id), [reaction()]]]),
      officialReactionAccount,
      reactionGraphQlResponseMutator: mutate
        ? (response) => { mutate(response); return response; }
        : null,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `reaction-official-identity-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    assert.equal(
      github.calls.filter(({ method, path }) =>
        method === "GET" && path === `/users/${encodeURIComponent(CODEX_BOT.login)}`
      ).length,
      4,
      suffix,
    );
  }
});

test("visible official reactions stay latched when a batched response later errors and disappears", async (context) => {
  const request = ordinaryRequest();
  let responses = 0;
  const github = createGitHubMock({
    issueComments: [request],
    reactionSnapshotsByCommentId: new Map([[String(request.id), [
      [
        reaction(),
        reaction({ id: 22_002, content: "eyes", created_at: "2026-08-25T08:02:00Z" }),
      ],
      [reaction()],
      [reaction()],
      [reaction()],
    ]]]),
    reactionGraphQlResponseMutator: (response) => {
      responses += 1;
      if (responses === 1) response.errors = [{ message: "synthetic partial reaction batch" }];
      return response;
    },
  });
  const environment = runtimeEnvironment(context, { suffix: "reaction-batch-partial-graphql-error" });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /reaction-rest:101.*22002.*disappeared/iu);
  assert.ok(responses > 1, "the first partial response is followed by fresh inventories");
  assert.equal(hasRequestReactionRestRead(github, request.id), false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("valid reaction identities preceding an oversized GraphQL page remain latched", async (context) => {
  const request = ordinaryRequest();
  const oversizedPage = [
    reaction(),
    reaction({ id: 22_102, content: "eyes", created_at: "2026-08-25T08:02:00Z" }),
    ...Array.from({ length: 99 }, (_, index) => reaction({
      id: 22_200 + index,
      content: "heart",
      user: HUMAN,
    })),
  ];
  const github = createGitHubMock({
    issueComments: [request],
    reactionSnapshotsByCommentId: new Map([[String(request.id), [
      oversizedPage,
      [reaction()],
      [reaction()],
      [reaction()],
    ]]]),
    reactionGraphQlPageSize: 101,
  });
  const environment = runtimeEnvironment(context, { suffix: "oversized-reaction-page-latch" });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /reaction-rest:101.*22102.*disappeared/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
  assert.equal(hasRequestReactionRestRead(github, request.id), false);
});

test("GraphQL User-typed Codex reactions require and accept exact REST Bot binding", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [
      reaction(),
      reaction({
        id: 592,
        content: "eyes",
        created_at: "2026-08-25T08:02:00Z",
        user: { ...CODEX_BOT, type: "User" },
      }),
    ]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "invalid-provider-reaction-provenance",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.match(result.report.reason, /review is still in progress/iu);
  assert.equal(result.report.counts.indeterminate, 0);
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" && path === `/users/${encodeURIComponent(CODEX_BOT.login)}`
    ).length,
    2,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("invalid-provenance Codex reactions remain protected run evidence", async (context) => {
  const wrongTypeEyes = reaction({
    id: 593,
    content: "eyes",
    created_at: "2026-08-25T08:02:00Z",
    user: { ...CODEX_BOT, type: "User" },
  });
  for (const [suffix, github, expectedReason] of [
    [
      "disappearing",
      createGitHubMock({
        issueComments: [workflowRequest()],
        reactionSnapshotsByCommentId: new Map([["101", [
          [reaction(), wrongTypeEyes],
          [reaction()],
          [reaction()],
          [reaction()],
        ]]]),
      }),
      /reaction-rest:101.*593.*disappeared/iu,
    ],
    [
      "mixed-provenance-duplicate",
      createGitHubMock({
        issueComments: [workflowRequest()],
        reactionsByCommentId: new Map([["101", [
          wrongTypeEyes,
          reaction({
            id: 593,
            content: "+1",
            created_at: "2026-08-25T08:03:00Z",
          }),
        ]]]),
      }),
      /repeated official Codex identity 593/iu,
    ],
  ]) {
    const environment = runtimeEnvironment(context, {
      suffix: `invalid-provider-reaction-${suffix}`,
    });

    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 4,
    });

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.match(result.report.reason, expectedReason, suffix);
    assert.equal(
      github.statusWrites.some(({ state }) => state === "success"),
      false,
      suffix,
    );
  }
});

test("a provider reaction observed before a later-page failure remains latched", async (context) => {
  const plusOne = reaction();
  const eyes = reaction({
    id: 502,
    content: "eyes",
    created_at: "2026-08-25T08:02:00Z",
  });
  const humanHearts = Array.from({ length: 100 }, (_, index) => reaction({
    id: 600 + index,
    content: "heart",
    created_at: "2026-08-25T08:03:00Z",
    user: HUMAN,
  }));
  const duplicateHumanTail = reaction({
    id: 600,
    content: "heart",
    created_at: "2026-08-25T08:03:00Z",
    user: HUMAN,
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionSnapshotsByCommentId: new Map([["101", [
      [plusOne, eyes, ...humanHearts.slice(0, 98), duplicateHumanTail],
      [plusOne, ...humanHearts],
      [plusOne, ...humanHearts],
      [plusOne, ...humanHearts],
    ]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "partial-provider-reaction-page-latch",
  });

  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /reaction-rest:101.*502.*disappeared/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("GraphQL issue-comment edit inventory paginates completely within the default budget", async (context) => {
  const comments = [
    workflowRequest(),
    ...Array.from({ length: 200 }, (_, index) => genericComment(1_000 + index)),
  ];
  const github = createGitHubMock({
    issueComments: comments,
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "graphql-comment-edit-pagination",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "success");
  const calls = github.calls.filter(({ path, body }) =>
    path === "/graphql" && body?.query?.includes("CodexReviewGateDeletedComments")
  );
  assert.equal(calls.length, 12);
  assert.deepEqual(calls.map(({ body }) => body.variables.commentCursor), [
    null,
    "issue-comment:100",
    "issue-comment:200",
    null,
    "issue-comment:100",
    "issue-comment:200",
    null,
    "issue-comment:100",
    "issue-comment:200",
    null,
    "issue-comment:100",
    "issue-comment:200",
  ]);
  assert.deepEqual(calls.slice(0, 3).map(({ body }) => body.variables.includeDeleted), [
    true,
    false,
    false,
  ]);
  for (const { body } of calls) {
    assert.match(body.query, /comments\(\s*first:\s*100/su);
    assert.match(body.query, /databaseId:\s*fullDatabaseId/u);
    assert.match(body.query, /lastEditedAt/u);
  }
});

test("GraphQL issue-comment edit pagination and REST reconciliation fail closed", async (context) => {
  const first = workflowRequest();
  const second = genericComment(102);
  const third = genericComment(103);
  const cases = [
    ["total-count-drift", 1, (response, { commentCursor }) => {
      if (commentCursor !== "issue-comment:1") return response;
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.comments;
      connection.totalCount = 4;
      connection.pageInfo = {
        hasNextPage: true,
        endCursor: "issue-comment:2",
      };
      return mutated;
    }, /(?:total count changed|issue-comment totalCount decreased from 4 to 3)/iu],
    ["cursor-loop", 1, (response, { commentCursor }) => {
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.comments;
      if (commentCursor === null) {
        connection.pageInfo.endCursor = "issue-comment:loop";
      } else if (commentCursor === "issue-comment:loop") {
        connection.nodes = [issueCommentEditGraphQlNode(second)];
        connection.pageInfo = {
          hasNextPage: true,
          endCursor: "issue-comment:loop",
        };
      }
      return mutated;
    }, /pagination repeated a cursor/iu],
    ["cross-page-duplicate", 1, (response, { commentCursor }) => {
      if (commentCursor !== "issue-comment:1") return response;
      const mutated = structuredClone(response);
      mutated.data.repository.pullRequest.comments.nodes = [
        issueCommentEditGraphQlNode(first),
      ];
      return mutated;
    }, /issue-comment 101 appeared more than once/iu],
    ["has-next-count", 1, (response, { commentCursor }) => {
      if (commentCursor !== null) return response;
      const mutated = structuredClone(response);
      mutated.data.repository.pullRequest.comments.pageInfo = {
        hasNextPage: false,
        endCursor: null,
      };
      return mutated;
    }, /edit connection was incomplete or inconsistent/iu],
    ["missing-full-id", 100, (response) => {
      const mutated = structuredClone(response);
      delete mutated.data.repository.pullRequest.comments.nodes[0].databaseId;
      return mutated;
    }, /edit metadata was incomplete or inconsistent/iu],
    ["missing-rest-mapping", 100, (response) => {
      const mutated = structuredClone(response);
      mutated.data.repository.pullRequest.comments.nodes[1].databaseId = "999";
      return mutated;
    }, /REST and GraphQL.*did not match/iu],
    ["body-skew", 100, (response) => {
      const mutated = structuredClone(response);
      mutated.data.repository.pullRequest.comments.nodes[0].body += " stale";
      return mutated;
    }, /REST and GraphQL.*did not match/iu],
  ];

  for (const [suffix, pageSize, mutate, expectedReason] of cases) {
    const github = createGitHubMock({
      issueComments: [first, second, third],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      deletedCommentPageSize: pageSize,
      deletedCommentResponseMutator: mutate,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `graphql-comment-edit-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.match(result.report.reason, expectedReason, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("an edit observed on a later failing GraphQL page remains latched", async (context) => {
  const edited = genericComment(102);
  edited.last_edited_at = "2026-08-25T07:00:00.500Z";
  edited.graphql_updated_at = "2026-08-25T07:00:00.500Z";
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [workflowRequest(), edited],
      [workflowRequest()],
      [workflowRequest()],
      [workflowRequest()],
    ],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentPageSize: 1,
    deletedCommentResponseMutator: (response, { commentCursor, snapshotIndex }) => {
      if (snapshotIndex !== 0 || commentCursor !== "issue-comment:1") return response;
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.comments;
      connection.totalCount = 3;
      connection.pageInfo = {
        hasNextPage: true,
        endCursor: "issue-comment:2",
      };
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "partial-issue-comment-edit-page-latch",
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
    /(?:edit metadata.*102.*(?:disappeared|moved backwards)|issue-comment totalCount decreased from 3 to 1|Previously observed graphql issue-comment 102 disappeared)/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a conflicting duplicate GraphQL comment permanently poisons reconciliation", async (context) => {
  const conflicting = findingIssueComment(HEAD, {
    id: 101,
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:00:00Z",
  });
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [workflowRequest(), genericComment(102)],
      [workflowRequest()],
      [workflowRequest()],
      [workflowRequest()],
    ],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentPageSize: 1,
    deletedCommentResponseMutator: (response, { commentCursor, snapshotIndex }) => {
      if (snapshotIndex !== 0 || commentCursor !== "issue-comment:1") return response;
      const mutated = structuredClone(response);
      mutated.data.repository.pullRequest.comments.nodes = [
        issueCommentEditGraphQlNode(conflicting),
      ];
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "conflicting-graphql-comment-duplicate",
  });
  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /issue-comment 101 changed across paginated inventory/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an identical duplicate GraphQL comment permanently poisons reconciliation", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    deletedCommentPageSize: 1,
    deletedCommentResponseMutator: (response, { commentCursor, snapshotIndex }) => {
      if (snapshotIndex !== 0 || commentCursor !== "issue-comment:1") return response;
      const mutated = structuredClone(response);
      mutated.data.repository.pullRequest.comments.nodes = [
        issueCommentEditGraphQlNode(workflowRequest()),
      ];
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "identical-graphql-comment-duplicate",
  });

  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /issue-comment 101 appeared more than once/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an observed comment identity cannot disappear from a later complete inventory", async (context) => {
  const phantom = genericComment(999);
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [workflowRequest(), phantom],
      [workflowRequest(), cleanIssueComment(HEAD)],
      [workflowRequest(), cleanIssueComment(HEAD)],
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "invalid-page-comment-id-latch",
  });

  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /(?:rest|graphql) issue-comment 999 disappeared/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("all visible history evidence is latched before any combined response failure", async (context) => {
  const edited = workflowRequest({
    last_edited_at: "2026-08-25T08:00:00.500Z",
    graphql_updated_at: "2026-08-25T08:00:00.500Z",
  });
  const unedited = workflowRequest({ last_edited_at: null });
  for (const [suffix, mutate, expectedReason] of [
    ["deleted-connection", (response) => {
      delete response.data.repository.pullRequest.timelineItems.totalCount;
    }, /(?:edit metadata.*101.*(?:disappeared|moved backwards)|issue-comment 101 updatedAt changed)/iu],
    ["top-level-errors", (response) => {
      response.errors = [{ message: "synthetic partial GraphQL failure" }];
    }, /(?:edit metadata.*101.*(?:disappeared|moved backwards)|issue-comment 101 updatedAt changed)/iu],
  ]) {
    const github = createGitHubMock({
      issueCommentSnapshots: [
        [edited],
        [unedited],
        [unedited],
        [unedited],
      ],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      deletedCommentResponseMutator: (response, { snapshotIndex }) => {
        if (snapshotIndex !== 0) return response;
        const mutated = structuredClone(response);
        mutate(mutated);
        return mutated;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `combined-comment-history-${suffix}`,
    });
    const { result } = await runGate(environment, github, {
      stabilityWindowMs: 4,
    });
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.match(result.report.reason, expectedReason, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("REST and GraphQL comment conflicts permanently poison the stability run", async (context) => {
  const clean = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const finding = findingIssueComment(HEAD, {
    id: 201,
    created_at: clean.created_at,
    updated_at: clean.updated_at,
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), clean],
    deletedCommentResponseMutator: (response, { snapshotIndex }) => {
      if (snapshotIndex !== 0) return response;
      const mutated = structuredClone(response);
      const node = mutated.data.repository.pullRequest.comments.nodes.find(
        ({ databaseId }) => databaseId === "201",
      );
      node.body = finding.body;
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "rest-graphql-comment-conflict-poison",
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
    /REST and GraphQL issue-comment metadata did not match for 201/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an exact-refetch comment conflict permanently poisons the stability run", async (context) => {
  const clean = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const finding = findingIssueComment(HEAD, {
    id: 201,
    created_at: clean.created_at,
    updated_at: clean.updated_at,
  });
  let providerRefetches = 0;
  const github = createGitHubMock({
    issueComments: [workflowRequest(), clean],
    commentRefetchMutator: (comment) => {
      if (String(comment.id) !== "201") return comment;
      providerRefetches += 1;
      return providerRefetches === 1 ? finding : comment;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "exact-refetch-comment-conflict-poison",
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
    /Previously observed rest issue-comment 201 changed/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("comment reconciliation latches conflicts even when another carrier read fails", async (context) => {
  const clean = cleanIssueComment(HEAD);
  const finding = findingIssueComment(HEAD, {
    id: clean.id,
    created_at: clean.created_at,
    updated_at: clean.updated_at,
  });
  let reviewReads = 0;
  const github = createGitHubMock({
    issueComments: [workflowRequest(), clean],
    requestInterceptor: ({ method, path }) => {
      if (
        method === "GET" &&
        path === `/repos/${REPOSITORY}/pulls/${PR}/reviews` &&
        reviewReads < 3
      ) {
        reviewReads += 1;
        return jsonResponse({ message: "synthetic review read failure" }, 502);
      }
      return undefined;
    },
    deletedCommentResponseMutator: (response, { snapshotIndex }) => {
      if (snapshotIndex !== 0) return response;
      const mutated = structuredClone(response);
      const node = mutated.data.repository.pullRequest.comments.nodes.find(
        ({ databaseId }) => databaseId === String(clean.id),
      );
      node.body = finding.body;
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "parallel-carrier-failure-comment-conflict",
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
    /REST and GraphQL issue-comment metadata did not match for 201/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("REST issue-comment pagination latches valid earlier-page carriers before failure", async (context) => {
  const firstPage = [
    workflowRequest(),
    findingIssueComment(HEAD, {
      id: 201,
      created_at: "2026-08-25T08:01:00Z",
      updated_at: "2026-08-25T08:01:00Z",
    }),
    ...Array.from({ length: 98 }, (_, index) => genericComment(1_000 + index)),
  ];
  const stable = [workflowRequest(), cleanIssueComment(HEAD)];
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [...firstPage, workflowRequest()],
      stable,
      stable,
    ],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
    deletedCommentResponseMutator: (response) => {
      const mutated = structuredClone(response);
      mutated.data.repository.pullRequest.comments = {
        totalCount: stable.length,
        nodes: stable.map(issueCommentEditGraphQlNode),
        pageInfo: { hasNextPage: false, endCursor: null },
      };
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "rest-partial-page-carrier-latch",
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
    /pull-request issue comments contains duplicate identity 101/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("review exact-refetch conflicts permanently poison the stability run", async (context) => {
  const finding = findingReview(HEAD, {
    id: 401,
    submitted_at: "2026-08-25T08:01:00Z",
  });
  let exactReads = 0;
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewSnapshots: [[finding], [], []],
    reviewRefetchMutator: (review) => {
      exactReads += 1;
      return exactReads === 1
        ? { ...review, state: "APPROVED", body: "Synthetic changed exact review" }
        : review;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-exact-refetch-conflict-poison",
  });

  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /review-rest issue-comment 401 changed/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a PR-count mismatch cannot forget a newly visible physical boundary", async (context) => {
  const physicalOnly = ordinaryRequest({
    id: 102,
    user: ACTIONS_BOT,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [workflowRequest(), physicalOnly],
      [workflowRequest()],
      [workflowRequest()],
    ],
    pullRequestOverrides: { comments: 1 },
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pr-count-physical-boundary-latch",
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
    /(?:issue-comment totalCount decreased from 2 to 1|issue-comment 102 disappeared)/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("GraphQL base-epoch errors fail closed without publishing success", async (context) => {
  const github = createGitHubMock({
    issueComments: [ordinaryRequest(), cleanIssueComment(HEAD)],
    baseEpochResponseMutator: (response) => ({
      ...response,
      errors: [{ message: "synthetic timeline error" }],
    }),
  });
  const environment = runtimeEnvironment(context, { suffix: "base-epoch-graphql-error" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.equal(result.report.retrySafe, false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("semantic safe reads retry GraphQL and GET transport or decode failures", async (context) => {
  const cases = [
    {
      suffix: "graphql-http-retry",
      route: ({ method, path }) => method === "POST" && path === "/graphql",
      firstResponse: () => jsonResponse({ message: "synthetic GraphQL retry" }, 502),
    },
    {
      suffix: "graphql-transport-retry",
      route: ({ method, path }) => method === "POST" && path === "/graphql",
      firstResponse: () => { throw new Error("synthetic GraphQL transport failure"); },
    },
    {
      suffix: "get-body-retry",
      route: ({ method, path }) =>
        method === "GET" && path === `/repos/${REPOSITORY}`,
      firstResponse: () => failingBodyResponse("synthetic body stream failure"),
    },
    {
      suffix: "get-non-json-retry",
      route: ({ method, path }) =>
        method === "GET" && path === `/repos/${REPOSITORY}`,
      firstResponse: () => new Response("not json", { status: 200 }),
    },
  ];

  for (const { suffix, route, firstResponse } of cases) {
    let intercepted = false;
    const request = ordinaryRequest();
    const github = createGitHubMock({
      issueComments: [request, cleanIssueComment(HEAD)],
      reactionsByCommentId: new Map([[String(request.id), [reaction({
        content: "eyes",
        created_at: "2026-08-25T08:00:30Z",
      })]]]),
      requestInterceptor: (request) => {
        if (!intercepted && route(request)) {
          intercepted = true;
          return firstResponse();
        }
        return undefined;
      },
    });
    const environment = runtimeEnvironment(context, { suffix });
    const { result } = await runGate(environment, github);
    assert.equal(intercepted, true, suffix);
    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});

test("safe-read exhaustion is retry-safe but deterministic schema and size failures are not", async (context) => {
  const repositoryPath = `/repos/${REPOSITORY}`;
  for (const status of [401, 403]) {
    const github = createGitHubMock({
      requestInterceptor: ({ method, path }) =>
        method === "GET" && path === repositoryPath
          ? jsonResponse({ message: "synthetic permission failure" }, status)
          : undefined,
    });
    const environment = runtimeEnvironment(context, { suffix: `http-${status}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.recoveryCode, "repair_permissions", String(status));
    assert.equal(result.report.retrySafe, false, String(status));
    assert.equal(
      github.calls.filter(({ method, path }) => method === "GET" && path === repositoryPath).length,
      1,
      String(status),
    );
  }

  const exhausted = createGitHubMock({
    requestInterceptor: ({ method, path }) =>
      method === "GET" && path === repositoryPath
        ? jsonResponse({ message: "synthetic transient failure" }, 502)
        : undefined,
  });
  const exhaustedEnvironment = runtimeEnvironment(context, {
    suffix: "safe-read-exhausted",
  });
  const { result: exhaustedResult } = await runGate(exhaustedEnvironment, exhausted);
  assert.equal(exhaustedResult.report.recoveryCode, "retry_reconcile");
  assert.equal(exhaustedResult.report.retrySafe, true);
  assert.equal(
    exhausted.calls.filter(({ method, path }) =>
      method === "GET" && path === repositoryPath
    ).length,
    3,
  );

  for (const [suffix, response] of [
    ["deterministic-schema", jsonResponse({ id: REPO_ID })],
    ["deterministic-size", new Response("x".repeat(8 * 1024 * 1024 + 1), { status: 200 })],
  ]) {
    let used = false;
    const github = createGitHubMock({
      requestInterceptor: ({ method, path }) => {
        if (!used && method === "GET" && path === repositoryPath) {
          used = true;
          return response;
        }
        return undefined;
      },
    });
    const environment = runtimeEnvironment(context, { suffix });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.retrySafe, false, suffix);
    assert.notEqual(result.report.recoveryCode, "retry_reconcile", suffix);
    assert.equal(
      github.calls.filter(({ method, path }) =>
        method === "GET" && path === repositoryPath
      ).length,
      1,
      suffix,
    );
  }
});

test("base-epoch GraphQL accepts unrelated timeline items with no filtered event", async (context) => {
  const request = ordinaryRequest();
  const github = createGitHubMock({
    issueComments: [request, cleanIssueComment(HEAD)],
    reactionsByCommentId: new Map([[String(request.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:00:30Z",
    })]]]),
    baseEpochResponseMutator: (response) => ({
      ...response,
      data: {
        ...response.data,
        repository: {
          ...response.data.repository,
          pullRequest: {
            ...response.data.repository.pullRequest,
            baseEpochTimelineItems: {
              totalCount: 13,
              filteredCount: 0,
              pageCount: 0,
              nodes: [],
            },
          },
        },
      },
    }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "base-epoch-unrelated-timeline-items",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "success");
});

test("pull_request verifier admits supported lifecycle actions including native stacked", async (context) => {
  for (const action of ["opened", "reopened", "synchronize", "ready_for_review", "stacked"]) {
    const github = createGitHubMock({
      ...(action === "stacked"
        ? { pullRequestOverrides: { stack: nativeStack({ position: 1 }) } }
        : {}),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `pull-request-${action}`,
      event: pullRequestEvent(action),
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome, "pending", action);
    assert.equal(result.report.recoveryCode, "wait_provider", action);
  }
});

test("stacked lifecycle action requires current valid API stack metadata", async (context) => {
  for (const stack of [undefined, null, {
    number: 1,
    size: 2,
    position: 3,
    base: { ref: "main", sha: BASE },
  }]) {
    const github = createGitHubMock({
      ...(stack === undefined ? {} : { pullRequestOverrides: { stack } }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `stacked-event-no-api-stack-${stack === undefined ? "missing" : stack === null ? "null" : "malformed"}`,
      event: pullRequestEvent("stacked"),
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.report.gateOutcome, "not_applicable");
    assert.equal(result.report.recoveryCode, "unsupported_target");
    assert.deepEqual(github.statusWrites, []);
  }
});

test("pull_request edited accepts metadata edits and requires confirmed real base retargets", async (context) => {
  const github = createGitHubMock({
    baseEpoch: baseRefChangedEvent(),
    issueComments: [
      workflowRequest({
        created_at: "2026-08-25T08:10:00Z",
        updated_at: "2026-08-25T08:10:00Z",
      }),
      cleanIssueComment(HEAD.slice(0, 10), {
        created_at: "2026-08-25T08:12:00Z",
        updated_at: "2026-08-25T08:12:00Z",
      }),
    ],
    reviewThreads: [reviewThread({ isResolved: true })],
  });
  const retargetEnvironment = runtimeEnvironment(context, {
    suffix: "pull-request-edited-base-retarget",
    event: pullRequestEvent("edited", {
      changes: { base: { ref: { from: "release" } } },
    }),
  });
  const retarget = await runGate(retargetEnvironment, github);
  assert.equal(retarget.result.exitCode, 0, retarget.result.report.reason);
  assert.equal(retarget.result.report.gateOutcome, "success");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);

  const laggedGitHub = createGitHubMock({
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T07:58:00Z" }),
    issueComments: [
      workflowRequest({
        created_at: "2026-08-25T08:10:00Z",
        updated_at: "2026-08-25T08:10:00Z",
      }),
      cleanIssueComment(HEAD.slice(0, 10), {
        created_at: "2026-08-25T08:12:00Z",
        updated_at: "2026-08-25T08:12:00Z",
      }),
    ],
    commitResolution: () => ({ data: { sha: HEAD } }),
  });
  const laggedEnvironment = runtimeEnvironment(context, {
    suffix: "pull-request-edited-base-epoch-lagged",
    event: pullRequestEvent("edited", {
      changes: { base: { ref: { from: "release" } } },
    }),
  });
  const { result: laggedResult } = await runGate(laggedEnvironment, laggedGitHub);
  assert.equal(laggedResult.report.gateOutcome, "pending");
  assert.equal(laggedResult.report.recoveryCode, "wait_then_reconcile");
  assert.match(laggedResult.report.reason, /not yet confirmed by the latest base-ref timeline epoch/u);
  assert.equal(laggedGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const stackedGitHub = createGitHubMock({
    pullRequestOverrides: {
      base: { ref: "feature-base" },
      stack: nativeStack({ position: 2 }),
    },
    baseEpoch: baseRefChangedEvent({
      previousRefName: "main",
      currentRefName: "feature-base",
    }),
    issueComments: [
      workflowRequest({
        body: canonicalRequestBody(HEAD, {
          baseRef: "feature-base",
          runId: "124",
        }),
        created_at: "2026-08-25T08:10:00Z",
        updated_at: "2026-08-25T08:10:00Z",
      }),
      cleanIssueComment(HEAD.slice(0, 10), {
        created_at: "2026-08-25T08:12:00Z",
        updated_at: "2026-08-25T08:12:00Z",
      }),
    ],
    commitResolution: () => ({ data: { sha: HEAD } }),
  });
  const stackedEvent = pullRequestEvent("edited", {
    changes: { base: { ref: { from: "main" } } },
  });
  stackedEvent.pull_request.base.ref = "feature-base";
  const stackedEnvironment = runtimeEnvironment(context, {
    suffix: "pull-request-edited-native-stack-retarget",
    event: stackedEvent,
  });
  const { result: stackedResult } = await runGate(stackedEnvironment, stackedGitHub);
  assert.equal(stackedResult.report.gateOutcome, "success", stackedResult.report.reason);

  for (const [suffix, changes] of [
    ["title", { title: { from: "Before" } }],
    ["body", { body: { from: "Before" } }],
  ]) {
    const github = createGitHubMock({
      issueComments: [cleanIssueComment(HEAD)],
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `pull-request-edited-${suffix}`,
      event: pullRequestEvent("edited", { changes }),
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(github.requestBodies.length, 0, suffix);
    assert.equal(github.calls.some(({ path }) => path.includes("/reactions")), false, suffix);
    assert.equal(github.calls.some(({ path }) =>
      path.includes("/collaborators/") && path.endsWith("/permission")
    ), false, suffix);
  }

  for (const [suffix, changes] of [
    ["same-base", { base: { ref: { from: "main" } } }],
    ["missing-base-ref", { base: { ref: {} } }],
    ["empty-base-ref-from", { base: { ref: { from: "" } } }],
    ["invalid-base-ref-from", { base: { ref: { from: 42 } } }],
    ["missing-base-ref-object", { base: null }],
  ]) {
    const environment = runtimeEnvironment(context, {
      suffix: `pull-request-edited-${suffix}`,
      event: pullRequestEvent("edited", { changes }),
    });
    const result = await runV2GateCli({
      environment,
      fetchImpl: async () => { throw new Error("fetch must not run"); },
    });
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.match(result.report.reason, /read-only verifier contract/u, suffix);
  }
});

test("a direct clean needs to be strictly newer than an observed base-retarget epoch, not the verifier run", async (context) => {
  const epoch = baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" });
  const event = pullRequestEvent("edited", {
    changes: { base: { ref: { from: "release" } } },
  });
  const acceptedGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [cleanIssueComment(HEAD.slice(0, 10), {
      created_at: "2026-08-25T08:06:00Z",
      updated_at: "2026-08-25T08:06:00Z",
    })],
    commitResolution: () => ({ data: { sha: HEAD } }),
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const acceptedEnvironment = runtimeEnvironment(context, {
    suffix: "direct-clean-after-retarget-before-verifier",
    event,
  });
  const { result: accepted } = await runGate(acceptedEnvironment, acceptedGitHub);
  assert.equal(accepted.exitCode, 0, accepted.report.reason);
  assert.equal(accepted.report.gateOutcome, "success");
  assert.equal(acceptedGitHub.calls.some(({ path }) => path.includes("/reactions")), false);
  assert.equal(acceptedGitHub.calls.some(({ path }) =>
    path.includes("/collaborators/") && path.endsWith("/permission")
  ), false);

  for (const [suffix, cleanAt] of [
    ["before-epoch", "2026-08-25T08:04:59Z"],
    ["same-second-as-epoch", "2026-08-25T08:05:00Z"],
  ]) {
    const github = createGitHubMock({
      baseEpoch: epoch,
      issueComments: [cleanIssueComment(HEAD, {
        created_at: cleanAt,
        updated_at: cleanAt,
      })],
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `direct-clean-retarget-floor-${suffix}`,
      event,
    });
    const { result } = await runGate(environment, github);
    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.match(
      readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8"),
      /strictly newer than that retarget/u,
      suffix,
    );
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});

test("pull_request verifier fails closed for altered launch or target bindings", async (context) => {
  const successRequest = ordinaryRequest();
  const successEvidence = [successRequest, cleanIssueComment(HEAD)];
  const successReactions = new Map([[String(successRequest.id), [reaction({
    content: "eyes",
    created_at: "2026-08-25T08:00:30Z",
  })]]]);
  const bindingReason =
    "The pull_request verifier is not bound to the exact current PR head, base, and " +
    "test-merge commit";
  const controlGitHub = createGitHubMock({
    issueComments: successEvidence,
    reactionsByCommentId: successReactions,
  });
  const controlEnvironment = runtimeEnvironment(context, {
    suffix: "pull-request-binding-control",
  });
  const { result: control } = await runGate(controlEnvironment, controlGitHub);
  assert.equal(control.exitCode, 0);
  assert.equal(control.report.gateOutcome, "success");

  const cases = [
    {
      label: "github-sha",
      mutateEnvironment: (environment) => { environment.GITHUB_SHA = NEXT_HEAD; },
      expectedReason: `${bindingReason}: runtime_merge_sha`,
      expectedReadCount: 2,
    },
    {
      label: "github-ref",
      mutateEnvironment: (environment) => { environment.GITHUB_REF = "refs/heads/main"; },
      expectedReason: `${bindingReason}: runtime_merge_ref`,
      expectedReadCount: 2,
    },
    {
      label: "event-repository",
      mutateEvent: (event) => { event.repository.full_name = "other/repository"; },
      expectedReason: "pull_request trigger did not satisfy the exact read-only verifier contract",
      expectedReadCount: 0,
    },
    {
      label: "event-head",
      mutateEvent: (event) => { event.pull_request.head.sha = NEXT_HEAD; },
      expectedReason: "pull_request trigger did not satisfy the exact read-only verifier contract",
      expectedReadCount: 0,
    },
    {
      label: "event-base",
      mutateEvent: (event) => { event.pull_request.base.sha = NEXT_HEAD; },
      expectedReason: `${bindingReason}: event_base_sha`,
      expectedReadCount: 2,
    },
    {
      label: "event-base-ref",
      mutateEvent: (event) => { event.pull_request.base.ref = "release"; },
      expectedReason: `${bindingReason}: event_base_ref`,
      expectedReadCount: 2,
    },
    {
      label: "event-head-ref",
      mutateEvent: (event) => { event.pull_request.head.ref = "replacement"; },
      expectedReason: `${bindingReason}: event_head_ref`,
      expectedReadCount: 2,
    },
    {
      label: "event-base-repository",
      mutateEvent: (event) => {
        event.pull_request.base.repo.full_name = "other/repository";
      },
      expectedReason: "pull_request trigger did not satisfy the exact read-only verifier contract",
      expectedReadCount: 0,
    },
    {
      label: "event-head-repository",
      mutateEvent: (event) => {
        event.pull_request.head.repo.full_name = "other/repository";
      },
      expectedReason: "pull_request trigger did not satisfy the exact read-only verifier contract",
      expectedReadCount: 0,
    },
    {
      label: "fresh-head",
      githubOptions: { pullRequestOverrides: { head: { sha: NEXT_HEAD } } },
      expectedReason: `${bindingReason}: current_head_sha`,
      expectedReadCount: 2,
    },
    {
      label: "fresh-head-ref",
      githubOptions: { pullRequestOverrides: { head: { ref: "replacement" } } },
      expectedReason: `${bindingReason}: event_head_ref`,
      expectedReadCount: 2,
    },
    {
      label: "fresh-fork",
      githubOptions: {
        pullRequestOverrides: { head: { repo: { full_name: "other/repository" } } },
      },
      expectedReason: "Action v2 does not support fork pull requests",
      expectedReadCount: 2,
    },
    {
      label: "fresh-base",
      githubOptions: { pullRequestOverrides: { base: { sha: NEXT_HEAD } } },
      expectedReason: `${bindingReason}: event_base_sha`,
      expectedReadCount: 2,
    },
    {
      label: "fresh-nondefault-base",
      githubOptions: { pullRequestOverrides: { base: { ref: "release" } } },
      expectedReason:
        "Action v2 requires the repository default branch or a valid native stacked pull request",
      expectedReadCount: 2,
    },
    {
      label: "operation",
      mutateEnvironment: (environment) => { environment.OPERATION_INPUT = "begin-review"; },
      expectedReason: "pull_request trigger did not satisfy the exact read-only verifier contract",
      expectedReadCount: 0,
    },
    {
      label: "request-review",
      mutateEnvironment: (environment) => { environment.REQUEST_REVIEW_INPUT = "true"; },
      expectedReason: "pull_request trigger did not satisfy the exact read-only verifier contract",
      expectedReadCount: 0,
    },
    {
      label: "request-comment",
      mutateEnvironment: (environment) => { environment.REQUEST_COMMENT_ID = "123"; },
      expectedReason: "pull_request trigger did not satisfy the exact read-only verifier contract",
      expectedReadCount: 0,
    },
  ];
  for (const scenario of cases) {
    const event = pullRequestEvent();
    scenario.mutateEvent?.(event);
    const environment = runtimeEnvironment(context, {
      suffix: `pull-request-binding-${scenario.label}`,
      event,
    });
    scenario.mutateEnvironment?.(environment);
    const github = createGitHubMock({
      issueComments: successEvidence,
      reactionsByCommentId: successReactions,
      ...scenario.githubOptions,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, scenario.label);
    assert.notEqual(result.report.gateOutcome, "success", scenario.label);
    assert.equal(result.report.reason, scenario.expectedReason, scenario.label);
    assert.equal(github.calls.length, scenario.expectedReadCount, scenario.label);
    assert.equal(
      github.calls.every(({ method }) => method === "GET"),
      true,
      scenario.label,
    );
    assert.deepEqual(github.statusWrites, [], scenario.label);
    assert.deepEqual(github.requestBodies, [], scenario.label);
    assert.deepEqual(github.rerunRequests, [], scenario.label);
    assert.deepEqual(github.stickyCreates, [], scenario.label);
    assert.deepEqual(github.stickyPatches, [], scenario.label);
  }
});

test("pull_request verifier accepts an unavailable or historical event test-merge SHA", async (context) => {
  const successRequest = ordinaryRequest();
  const successEvidence = [successRequest, cleanIssueComment(HEAD)];
  const successReactions = new Map([[String(successRequest.id), [reaction({
    content: "eyes",
    created_at: "2026-08-25T08:00:30Z",
  })]]]);
  for (const [label, mergeCommitSha] of [
    ["missing", null],
    ["historical", NEXT_HEAD],
  ]) {
    const event = pullRequestEvent();
    event.pull_request.merge_commit_sha = mergeCommitSha;
    const environment = runtimeEnvironment(context, {
      suffix: `pull-request-event-test-merge-${label}`,
      event,
    });
    const github = createGitHubMock({
      issueComments: successEvidence,
      reactionsByCommentId: successReactions,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, label);
    assert.equal(result.report.gateOutcome, "success", label);
  }
});

test("pull_request verifier rejects a changed test-merge commit without retargeting", async (context) => {
  const github = createGitHubMock({ pullRequestOverrides: { merge_commit_sha: NEXT_HEAD } });
  const environment = runtimeEnvironment(context, { suffix: "test-merge-drift" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.deepEqual(github.statusWrites, []);
});
