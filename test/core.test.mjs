import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import test from "node:test";

import {
  MAX_FINDING_ID_SAMPLES,
  MAX_STATE_COMMENT_BYTES,
  STATE_MARKER,
  activeMarkerAckTimedOut,
  activeMarkerIsObsolete,
  autoRetryEnabled,
  buildMarkerCommentBody,
  buildStateCommentBody,
  codexReviewBodyFindingSample,
  codexAutoReviewLooksOngoing,
  collectCodexThreadEvidence,
  collectCurrentHeadCodexFindings,
  collectUnresolvedCodexThreadFindings,
  codexInlineParentReviewBodyHasClosedGrammar,
  decideBootstrapProgress,
  eventMayHaveReadOnlyDependabotToken,
  eventModeHandlesEvent,
  failedFindingsRecoveryEnabled,
  findLatestTrustedMarkerComment,
  findLatestTrustedStateComment,
  hasTrustedGateStateOrMarker,
  hasNewCompletionComment,
  hasNewEyesTransition,
  hasNewPlusOneTransition,
  hasNewReviewTransition,
  isExactV2CodexProviderApp,
  isExactV2CodexProviderIdentity,
  isCodexSecurityReviewBody,
  isTrustedCodexRestUser,
  isCodexCompletionComment,
  isCurrentHeadCodexReviewBodyFinding,
  isRetryableHttpStatus,
  issueCommentIdentity,
  markerAckTimeoutSecondsForHistory,
  markerCanAcceptAckSignal,
  markerFromComment,
  markerTimeoutOutcome,
  NonJsonResponseError,
  normalizeEventMode,
  normalizeFailedFindingsRecoveryMode,
  normalizeMarkerAckTimeoutSeconds,
  parseCodexIssueCommentArtifact,
  parseCodexIssueCommentTerminalHeading,
  parseCodexReviewArtifact,
  parseCodexSecurityIssueCommentArtifact,
  parseCodexSecurityReviewArtifact,
  projectCodexBodyForGrammar,
  parseJsonResponseText,
  parseMarkerCommentBody,
  parseStateCommentBody,
  pullRequestIsDependabot,
  reconcileStateWithMarkerComment,
  reactionIdentity,
  restRequestRetryAllowed,
  retryAfterDelayMs,
  selectLatestCodexCompletionComment,
  shouldCreateFreshHeadMarker,
  shouldFailFindingsBeforeMarker,
  shouldSkipScheduledScanWithoutMarker,
  sortCodexArtifactsNewestFirst,
  stateNeedsFreshMarkerAfterMissingMarker,
  stateNeedsFreshMarkerAfterRecovery,
  stateFromRecoveredMarkerComment,
  summarizeFindingsForState,
  summarizeCodexReactions,
  summarizeCodexSignalReactions,
  V2_OFFICIAL_CODEX_BOT_LOGIN,
} from "../packages/action/src/core.mjs";

const FULL_SHA_A = "a".repeat(40);
const FULL_SHA_B = "b".repeat(40);
const LARGE_REVIEW_COMMENT_ID = 3634927460;
const LARGE_REVIEW_COMMENT_NODE_ID = "PRRC_kwDOReviewGate3634927460";
const CODEX_REVIEW_RECEIPT_ENVELOPE_V1 = "<!-- codex-review-receipt:v1 -->";

function reviewCommentNodeId(numericId) {
  return `PRRC_kwDOReviewGate${numericId}`;
}

function graphqlReviewComment(numericId, nodeId = reviewCommentNodeId(numericId)) {
  return {
    id: nodeId,
    fullDatabaseId: String(numericId),
  };
}

function liveCodexIssueComment(body, overrides = {}) {
  return {
    id: 101,
    body,
    created_at: "2026-07-23T08:00:00Z",
    updated_at: "2026-07-23T08:00:00Z",
    html_url: "https://github.com/owner/repo/issues/1#issuecomment-101",
    user: {
      login: "chatgpt-codex-connector[bot]",
      type: "Bot",
    },
    performed_via_github_app: {
      slug: "chatgpt-codex-connector",
    },
    ...overrides,
  };
}

function codexReviewReceiptEnvelope(body) {
  return `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${body}`;
}

function liveCodexReview(overrides = {}) {
  return {
    id: 201,
    state: "APPROVED",
    commit_id: FULL_SHA_A,
    submitted_at: "2026-07-23T08:01:00Z",
    html_url: "https://github.com/owner/repo/pull/1#pullrequestreview-201",
    user: {
      login: "chatgpt-codex-connector[bot]",
      type: "Bot",
    },
    ...overrides,
  };
}

test("v2 provider identity requires the exact REST Bot and relevant App", () => {
  const exactUser = { login: V2_OFFICIAL_CODEX_BOT_LOGIN, type: "Bot" };
  const exactApp = { slug: "chatgpt-codex-connector" };
  assert.equal(
    isExactV2CodexProviderIdentity(exactUser),
    true,
    "exact reaction actor",
  );
  const cases = [
    ["exact artifact actor and App", exactUser, exactApp, true],
    ["omitted relevant App value", exactUser, undefined, false],
    ["missing relevant App", exactUser, null, false],
    ["wrong relevant App", exactUser, { slug: "other-app" }, false],
    [
      "unbracketed login",
      { login: "chatgpt-codex-connector", type: "Bot" },
      exactApp,
      false,
    ],
    [
      "wrong user type",
      { login: V2_OFFICIAL_CODEX_BOT_LOGIN, type: "User" },
      exactApp,
      false,
    ],
    ["generic Bot", { login: "generic[bot]", type: "Bot" }, exactApp, false],
    ["correct App with wrong user", { login: "human", type: "User" }, exactApp, false],
  ];

  for (const [name, user, app, expected] of cases) {
    assert.equal(isExactV2CodexProviderIdentity(user, app), expected, name);
  }
  assert.equal(isExactV2CodexProviderApp(exactApp), true);
  assert.equal(isExactV2CodexProviderApp({ slug: "other-app" }), false);

  // The legacy v1 predicate remains configurable and accepts its frozen
  // unbracketed default login; v2 does not inherit that behavior.
  assert.equal(isTrustedCodexRestUser({
    login: "chatgpt-codex-connector",
    type: "Bot",
  }), true);
});

function officialCodexDisclosure() {
  return [
    "<details> <summary>ℹ️ About Codex in GitHub</summary>",
    "<br/>",
    "",
    "Codex has been enabled to automatically review pull requests in this repo. Reviews are triggered when you",
    "- Open a pull request for review",
    "- Mark a draft as ready",
    '- Comment "@codex review".',
    "",
    "If Codex has suggestions, it will comment; otherwise it will react with 👍.",
    "",
    "When you [sign up for Codex through ChatGPT](https://openai.com/codex), Codex can also answer questions or update the PR, like \"@codex address that feedback\".",
    "",
    "</details>",
  ].join("\n");
}

function pr215OfficialCodexDisclosure() {
  return [
    "<details> <summary>ℹ️ About Codex in GitHub</summary>",
    "<br/>",
    "",
    "[Your team has set up Codex to review pull requests in this repo](https://chatgpt.com/codex/cloud/settings/general). Reviews are triggered when you",
    "- Open a pull request for review",
    "- Mark a draft as ready",
    '- Comment "@codex review".',
    "",
    "If Codex has suggestions, it will comment; otherwise it will react with 👍.",
    "",
    "",
    "",
    'Codex can also answer questions or update the PR. Try commenting "@codex address that feedback".',
    "            ",
    "</details>",
  ].join("\n");
}

function parseCleanIssueCommentFirstLine(firstLine, { disclosure = false } = {}) {
  const lines = [
    firstLine,
    "",
    "**Reviewed commit:** `abcdef1234`",
  ];
  if (disclosure) {
    lines.push("", officialCodexDisclosure());
  }
  return parseCodexIssueCommentArtifact(
    liveCodexIssueComment(lines.join("\n")),
    { owner: "owner", repo: "repo" },
  );
}

function parseCleanTagline(tagline, options) {
  return parseCleanIssueCommentFirstLine(
    `Codex Review: Didn't find any major issues. ${tagline}`,
    options,
  );
}

function officialInlineParentReviewBody(
  commitRef = FULL_SHA_A.slice(0, 10),
  disclosure = officialCodexDisclosure(),
) {
  return [
    "### 💡 Codex Review",
    "",
    "Here are some automated review suggestions for this pull request.",
    "",
    `**Reviewed commit:** \`${commitRef}\``,
    "    ",
    "",
    disclosure,
  ].join("\n");
}

test("normalizes event mode configuration", () => {
  assert.equal(normalizeEventMode(""), "standard");
  assert.equal(normalizeEventMode("full"), "full");
  assert.equal(normalizeEventMode("comment-only"), "comment-only");
  assert.throws(() => normalizeEventMode(" FULL "), /exactly standard, comment-only, or full/);
  assert.throws(() => normalizeEventMode("reviews-only"), /exactly standard, comment-only, or full/);
});

test("filters optional workflow events by event mode", () => {
  assert.equal(eventModeHandlesEvent("issue_comment", "standard"), true);
  assert.equal(eventModeHandlesEvent("pull_request_review", "standard"), true);
  assert.equal(eventModeHandlesEvent("pull_request_review", "comment-only"), false);
  assert.equal(eventModeHandlesEvent("pull_request_review_comment", "standard"), false);
  assert.equal(eventModeHandlesEvent("pull_request_review_comment", "full"), true);
});

test("treats Dependabot event wakeups as read-only token candidates", () => {
  assert.equal(eventMayHaveReadOnlyDependabotToken("pull_request_target"), true);
  assert.equal(eventMayHaveReadOnlyDependabotToken("issue_comment"), true);
  assert.equal(eventMayHaveReadOnlyDependabotToken("pull_request_review"), true);
  assert.equal(eventMayHaveReadOnlyDependabotToken("pull_request_review_comment"), true);
  assert.equal(eventMayHaveReadOnlyDependabotToken("schedule"), false);
  assert.equal(eventMayHaveReadOnlyDependabotToken("workflow_dispatch"), false);
});

test("detects Dependabot-authored pull requests", () => {
  assert.equal(pullRequestIsDependabot({ user: { login: "dependabot[bot]" } }), true);
  assert.equal(pullRequestIsDependabot({ user: { login: "octocat" } }), false);
  assert.equal(pullRequestIsDependabot({}), false);
});

test("treats only explicit false as auto retry disabled", () => {
  assert.equal(autoRetryEnabled("false"), false);
  assert.equal(autoRetryEnabled(" FALSE "), false);
  assert.equal(autoRetryEnabled(""), true);
  assert.equal(autoRetryEnabled("0"), true);
});

test("treats only explicit false as failed findings recovery disabled", () => {
  assert.equal(failedFindingsRecoveryEnabled("false"), false);
  assert.equal(failedFindingsRecoveryEnabled(" FALSE "), false);
  assert.equal(failedFindingsRecoveryEnabled(""), true);
  assert.equal(failedFindingsRecoveryEnabled("0"), true);
});

test("normalizes failed findings recovery mode configuration", () => {
  assert.equal(normalizeFailedFindingsRecoveryMode(""), "head");
  assert.equal(normalizeFailedFindingsRecoveryMode("head"), "head");
  assert.equal(normalizeFailedFindingsRecoveryMode(" fresh "), "fresh");
  assert.throws(
    () => normalizeFailedFindingsRecoveryMode("strict"),
    /exactly head or fresh/,
  );
});

test("reads status context and hidden marker names from process environment at import time", () => {
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import { STATUS_CONTEXT, STATE_MARKER, MARKER_COMMENT } from './packages/action/src/core.mjs'; console.log(JSON.stringify({ STATUS_CONTEXT, STATE_MARKER, MARKER_COMMENT }));",
    ],
    {
      cwd: new URL("..", import.meta.url),
      env: {
        ...process.env,
        STATUS_CONTEXT: "custom/review-gate",
        STATE_MARKER: "custom-state-marker",
        MARKER_COMMENT: "custom-marker-comment",
      },
      encoding: "utf8",
    },
  );

  assert.deepEqual(JSON.parse(output), {
    STATUS_CONTEXT: "custom/review-gate",
    STATE_MARKER: "custom-state-marker",
    MARKER_COMMENT: "custom-marker-comment",
  });
});

test("does not reuse an unchanged +1 reaction", () => {
  const baseline = {
    id: "1",
    content: "+1",
    createdAt: "2026-04-26T10:00:00Z",
    user: "chatgpt-codex-connector[bot]",
  };

  assert.equal(
    hasNewPlusOneTransition(baseline, baseline, "2026-04-26T10:01:00Z"),
    false,
  );
});

test("requires the +1 transition to be after the marker", () => {
  const current = {
    id: "2",
    content: "+1",
    createdAt: "2026-04-26T10:00:00Z",
    user: "chatgpt-codex-connector[bot]",
  };

  assert.equal(
    hasNewPlusOneTransition(null, current, "2026-04-26T10:01:00Z"),
    false,
  );
});

test("accepts a new +1 identity after the marker", () => {
  const baseline = {
    id: "1",
    content: "+1",
    createdAt: "2026-04-26T10:00:00Z",
    user: "chatgpt-codex-connector[bot]",
  };
  const current = {
    id: "2",
    content: "+1",
    createdAt: "2026-04-26T10:05:00Z",
    user: "chatgpt-codex-connector[bot]",
  };

  assert.equal(
    hasNewPlusOneTransition(baseline, current, "2026-04-26T10:01:00Z"),
    true,
  );
});

test("accepts a same-second new +1 identity at the marker boundary", () => {
  const baseline = {
    id: "1",
    content: "+1",
    createdAt: "2026-04-26T10:01:00Z",
    user: "chatgpt-codex-connector[bot]",
  };
  const current = {
    id: "2",
    content: "+1",
    createdAt: "2026-04-26T10:01:00Z",
    user: "chatgpt-codex-connector[bot]",
  };

  assert.equal(
    hasNewPlusOneTransition(baseline, current, "2026-04-26T10:01:00Z"),
    true,
  );
  assert.equal(
    hasNewPlusOneTransition(current, current, "2026-04-26T10:01:00Z"),
    false,
  );
});

test("accepts a new Codex completion comment after the marker", () => {
  const baseline = {
    id: "1",
    createdAt: "2026-04-26T10:00:00Z",
    user: "chatgpt-codex-connector[bot]",
    url: "https://example.invalid/comments/1",
  };
  const current = {
    id: "2",
    createdAt: "2026-04-26T10:05:00Z",
    user: "chatgpt-codex-connector[bot]",
    url: "https://example.invalid/comments/2",
  };

  assert.equal(
    hasNewCompletionComment(baseline, current, "2026-04-26T10:01:00Z"),
    true,
  );
});

test("rejects a same-second Codex completion comment at the marker boundary", () => {
  const baseline = {
    id: "1",
    createdAt: "2026-04-26T10:01:00Z",
    user: "chatgpt-codex-connector[bot]",
    url: "https://example.invalid/comments/1",
  };
  const current = {
    id: "2",
    createdAt: "2026-04-26T10:01:00Z",
    user: "chatgpt-codex-connector[bot]",
    url: "https://example.invalid/comments/2",
  };

  assert.equal(
    hasNewCompletionComment(baseline, current, "2026-04-26T10:01:00Z"),
    false,
  );
  assert.equal(
    hasNewCompletionComment(current, current, "2026-04-26T10:01:00Z"),
    false,
  );
});

test("requires Codex completion comments to satisfy the configured marker buffer", () => {
  const sameSecond = {
    id: "1",
    createdAt: "2026-04-26T10:01:00Z",
    user: "chatgpt-codex-connector[bot]",
    url: "https://example.invalid/comments/1",
  };
  const tooSoon = {
    id: "2",
    createdAt: "2026-04-26T10:01:59Z",
    user: "chatgpt-codex-connector[bot]",
    url: "https://example.invalid/comments/2",
  };
  const afterBuffer = {
    id: "3",
    createdAt: "2026-04-26T10:02:00Z",
    user: "chatgpt-codex-connector[bot]",
    url: "https://example.invalid/comments/3",
  };

  assert.equal(
    hasNewCompletionComment(null, sameSecond, "2026-04-26T10:01:00Z", { bufferSeconds: 0 }),
    false,
  );
  assert.equal(
    hasNewCompletionComment(null, tooSoon, "2026-04-26T10:01:00Z", { bufferSeconds: 60 }),
    false,
  );
  assert.equal(
    hasNewCompletionComment(null, afterBuffer, "2026-04-26T10:01:00Z", { bufferSeconds: 60 }),
    true,
  );
});

test("requires Codex reviews to be strictly after the marker", () => {
  const sameSecondReview = {
    id: "2",
    submittedAt: "2026-04-26T10:01:00Z",
  };
  const afterMarkerReview = {
    id: "3",
    submittedAt: "2026-04-26T10:01:01Z",
  };

  assert.equal(
    hasNewReviewTransition(null, sameSecondReview, "2026-04-26T10:01:00Z"),
    false,
  );
  assert.equal(
    hasNewReviewTransition(null, afterMarkerReview, "2026-04-26T10:01:00Z"),
    true,
  );
});

test("starts marker ack timeout at the configured base", () => {
  assert.equal(markerAckTimeoutSecondsForHistory([], "head", 300, 1800), 300);
});

test("backs off marker ack timeout for consecutive missed acks on the same head", () => {
  const history = [];
  const observed = [];

  for (let index = 0; index < 5; index += 1) {
    observed.push(markerAckTimeoutSecondsForHistory(history, "head", 300, 1800));
    history.push({
      headSha: "head",
      outcome: "missed_ack",
    });
  }

  assert.deepEqual(observed, [300, 600, 1200, 1800, 1800]);
});

test("resets marker ack backoff after a different head or non-missed marker", () => {
  assert.equal(
    markerAckTimeoutSecondsForHistory(
      [
        { headSha: "head", outcome: "missed_ack" },
        { headSha: "other", outcome: "missed_ack" },
      ],
      "head",
      300,
      1800,
    ),
    300,
  );
  assert.equal(
    markerAckTimeoutSecondsForHistory(
      [
        { headSha: "head", outcome: "missed_ack" },
        { headSha: "head", outcome: "stalled" },
      ],
      "head",
      300,
      1800,
    ),
    300,
  );
});

test("caps default marker ack timeouts to shorter marker result timeout", () => {
  assert.deepEqual(
    normalizeMarkerAckTimeoutSeconds({
      markerTimeoutSeconds: 120,
      markerAckTimeoutSeconds: 300,
      markerAckTimeoutMaxSeconds: 1800,
    }),
    {
      markerAckTimeoutSeconds: 120,
      markerAckTimeoutMaxSeconds: 120,
    },
  );
});

test("keeps marker ack timeouts when they already fit within marker result timeout", () => {
  assert.deepEqual(
    normalizeMarkerAckTimeoutSeconds({
      markerTimeoutSeconds: 3600,
      markerAckTimeoutSeconds: 300,
      markerAckTimeoutMaxSeconds: 1800,
    }),
    {
      markerAckTimeoutSeconds: 300,
      markerAckTimeoutMaxSeconds: 1800,
    },
  );
});

test("times out only waiting-ack markers", () => {
  const createdAt = "2026-04-26T10:00:00Z";
  const nowMs = Date.parse("2026-04-26T10:05:00Z");

  assert.equal(
    activeMarkerAckTimedOut(
      { state: "waiting_ack", createdAt, ackTimeoutSeconds: 300 },
      nowMs,
      300,
    ),
    true,
  );
  assert.equal(
    activeMarkerAckTimedOut(
      { state: "waiting_result", createdAt, ackTimeoutSeconds: 300 },
      nowMs,
      300,
    ),
    false,
  );
});

test("uses fallback ack timeout for older active marker state", () => {
  assert.equal(
    activeMarkerAckTimedOut(
      { state: "waiting_ack", createdAt: "2026-04-26T10:00:00Z" },
      Date.parse("2026-04-26T10:05:00Z"),
      300,
    ),
    true,
  );
});

test("max wait timeout takes precedence over marker retry outcomes", () => {
  assert.equal(
    markerTimeoutOutcome(
      {
        state: "waiting_ack",
        ackDeadlineAt: "2026-04-26T10:01:00Z",
        nextRetryAt: "2026-04-26T10:01:00Z",
        maxWaitDeadlineAt: "2026-04-26T10:02:00Z",
      },
      Date.parse("2026-04-26T10:03:00Z"),
    ),
    "max_wait",
  );
  assert.equal(
    markerTimeoutOutcome(
      {
        state: "waiting_result",
        resultDeadlineAt: "2026-04-26T10:01:00Z",
        maxWaitDeadlineAt: "2026-04-26T10:02:00Z",
      },
      Date.parse("2026-04-26T10:03:00Z"),
    ),
    "max_wait",
  );
});

test("new eyes transition prevents marker ack timeout once state is waiting-result", () => {
  const activeMarker = {
    state: "waiting_ack",
    createdAt: "2026-04-26T10:00:00Z",
    ackTimeoutSeconds: 300,
  };
  const currentEyes = {
    id: "5",
    content: "eyes",
    createdAt: "2026-04-26T10:01:00Z",
    user: "chatgpt-codex-connector[bot]",
  };

  assert.equal(hasNewEyesTransition(null, currentEyes, activeMarker.createdAt), true);
  assert.equal(
    activeMarkerAckTimedOut(
      { ...activeMarker, state: "waiting_result", observedEyes: currentEyes },
      Date.parse("2026-04-26T10:05:00Z"),
      300,
    ),
    false,
  );
});

test("waiting-result markers do not consume repeated ack signals before stalled retry", () => {
  const activeMarker = {
    state: "waiting_result",
    createdAt: "2026-04-26T10:00:00Z",
    resultDeadlineAt: "2026-04-26T10:10:00Z",
    maxWaitDeadlineAt: "2026-04-26T12:00:00Z",
  };
  const eyes = {
    id: "1",
    content: "eyes",
    createdAt: "2026-04-26T10:01:00Z",
    user: "chatgpt-codex-connector[bot]",
  };
  const review = {
    id: "2",
    submittedAt: "2026-04-26T10:02:00Z",
  };

  assert.equal(markerTimeoutOutcome(activeMarker, Date.parse("2026-04-26T10:11:00Z")), "stalled");
  assert.equal(hasNewEyesTransition(null, eyes, activeMarker.createdAt), true);
  assert.equal(hasNewReviewTransition(null, review, activeMarker.createdAt), true);
  assert.equal(markerCanAcceptAckSignal(activeMarker), false);
});

test("requires Codex completion comments to be after the marker", () => {
  const current = {
    id: "2",
    createdAt: "2026-04-26T10:00:00Z",
    user: "chatgpt-codex-connector[bot]",
    url: "https://example.invalid/comments/2",
  };

  assert.equal(
    hasNewCompletionComment(null, current, "2026-04-26T10:01:00Z"),
    false,
  );
});

test("detects active markers from obsolete heads", () => {
  assert.equal(activeMarkerIsObsolete({ headSha: "old" }, "new"), true);
  assert.equal(activeMarkerIsObsolete({ headSha: "new" }, "new"), false);
  assert.equal(activeMarkerIsObsolete(null, "new"), false);
});

test("treats eyes as liveness only after the marker", () => {
  const current = {
    id: "5",
    content: "eyes",
    createdAt: "2026-04-26T10:05:00Z",
    user: "chatgpt-codex-connector[bot]",
  };

  assert.equal(hasNewEyesTransition(null, current, "2026-04-26T10:01:00Z"), true);
});

test("accepts same-second eyes when the reaction identity changed", () => {
  const baseline = {
    id: "4",
    content: "eyes",
    createdAt: "2026-04-26T10:01:00Z",
    user: "chatgpt-codex-connector[bot]",
  };
  const current = {
    id: "5",
    content: "eyes",
    createdAt: "2026-04-26T10:01:00Z",
    user: "chatgpt-codex-connector[bot]",
  };

  assert.equal(hasNewEyesTransition(baseline, current, "2026-04-26T10:01:00Z"), true);
  assert.equal(hasNewEyesTransition(current, current, "2026-04-26T10:01:00Z"), false);
});

test("summarizes only Codex bot signal reactions", () => {
  const issueReactions = [
    { id: 1, content: "+1", created_at: "2026-04-26T10:00:00Z", user: { login: "octocat" } },
    {
      id: 2,
      content: "+1",
      created_at: "2026-04-26T10:01:00Z",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
  ];
  const markerCommentReactions = [
    {
      id: 3,
      content: "eyes",
      created_at: "2026-04-26T10:02:00Z",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
  ];

  assert.deepEqual(summarizeCodexReactions([...issueReactions, ...markerCommentReactions]), {
    plusOne: reactionIdentity(issueReactions[1]),
    eyes: reactionIdentity(markerCommentReactions[0]),
  });
  assert.deepEqual(summarizeCodexSignalReactions(issueReactions, markerCommentReactions), {
    plusOne: null,
    eyes: reactionIdentity(markerCommentReactions[0]),
  });
});

test("filters malformed +1 audit identities without changing eyes signals", () => {
  const validPlusOne = {
    id: 2,
    content: "+1",
    created_at: "2026-04-26T10:01:00Z",
    user: { login: "chatgpt-codex-connector[bot]" },
  };
  const eyes = {
    id: 3,
    content: "eyes",
    created_at: "2026-04-26T10:02:00Z",
    user: { login: "chatgpt-codex-connector[bot]" },
  };
  const malformedPlusOnes = [
    ["missing id", { id: undefined }],
    ["null id", { id: null }],
    ["zero id", { id: 0 }],
    ["negative id", { id: -1 }],
    ["fractional id", { id: 4.5 }],
    ["string id", { id: "4" }],
    ["unsafe id", { id: Number.MAX_SAFE_INTEGER + 1 }],
    ["missing timestamp", { created_at: undefined }],
    ["invalid timestamp", { created_at: "not-a-timestamp" }],
    ["noncanonical timestamp", { created_at: "2026-04-26T10:03:00+00:00" }],
  ].map(([name, overrides]) => ({
    name,
    reaction: {
      id: 4,
      content: "+1",
      created_at: "2026-04-26T10:03:00Z",
      user: { login: "chatgpt-codex-connector[bot]" },
      ...overrides,
    },
  }));

  for (const { name, reaction } of malformedPlusOnes) {
    let auditSummary;
    assert.doesNotThrow(() => {
      auditSummary = summarizeCodexReactions([validPlusOne, reaction, eyes]);
    }, name);
    assert.deepEqual(
      auditSummary,
      {
        plusOne: reactionIdentity(validPlusOne),
        eyes: reactionIdentity(eyes),
      },
      name,
    );
    assert.deepEqual(
      summarizeCodexReactions([reaction, eyes]),
      {
        plusOne: null,
        eyes: reactionIdentity(eyes),
      },
      name,
    );
    assert.deepEqual(
      summarizeCodexSignalReactions([validPlusOne, reaction], [eyes]),
      {
        plusOne: null,
        eyes: reactionIdentity(eyes),
      },
      name,
    );
  }

  assert.equal(
    codexAutoReviewLooksOngoing({
      plusOne: reactionIdentity(validPlusOne),
      eyes: null,
    }),
    false,
  );
});

test("selects only Codex bot top-level completion comments", () => {
  const comments = [
    {
      id: 1,
      created_at: "2026-04-26T10:00:00Z",
      updated_at: "2026-04-26T10:00:00Z",
      html_url: "https://example.invalid/comments/1",
      body: "Codex Review: Didn't find any major issues.",
      user: { login: "octocat" },
    },
    {
      id: 2,
      created_at: "2026-04-26T10:01:00Z",
      updated_at: "2026-04-26T10:01:00Z",
      html_url: "https://example.invalid/comments/2",
      body: "To use Codex here, create a Codex account and connect to github.",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
    {
      id: 3,
      created_at: "2026-04-26T10:02:00Z",
      updated_at: "2026-04-26T10:02:00Z",
      html_url: "https://example.invalid/comments/3",
      body: "Codex Review: Didn't find any major issues. Chef's kiss.",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
  ];

  assert.equal(isCodexCompletionComment(comments[1]), false);
  assert.deepEqual(selectLatestCodexCompletionComment(comments), issueCommentIdentity(comments[2]));
});

test("retries only transient HTTP statuses", () => {
  assert.equal(isRetryableHttpStatus(504), true);
  assert.equal(isRetryableHttpStatus(502), true);
  assert.equal(isRetryableHttpStatus(422), false);
});

test("does not retry marker comment creation requests", () => {
  assert.equal(restRequestRetryAllowed("PATCH", "/repos/o/r/issues/comments/1", 504), true);
  assert.equal(restRequestRetryAllowed("GET", "/repos/o/r/pulls/1", 504), true);
  assert.equal(restRequestRetryAllowed("POST", "/repos/o/r/statuses/abc", 504), true);
  assert.equal(restRequestRetryAllowed("POST", "/repos/o/r/issues/1/comments", 504), false);
});

test("honors Retry-After response delays", () => {
  assert.equal(retryAfterDelayMs("2", 100), 2000);
  assert.equal(retryAfterDelayMs("invalid", 100), 100);
  assert.equal(retryAfterDelayMs(" ", 100), 100);
  assert.equal(retryAfterDelayMs("-1", 100), 100);
  assert.equal(retryAfterDelayMs("1.5", 100), 100);
  assert.equal(retryAfterDelayMs("1e2", 100), 100);
  assert.equal(
    retryAfterDelayMs("Wed, 21 Oct 2015 07:28:00 GMT", 100),
    0,
  );
});

test("parses JSON response text and accepts empty response bodies", () => {
  assert.deepEqual(parseJsonResponseText("{\"ok\":true}", "GET /repos/o/r"), { ok: true });
  assert.equal(parseJsonResponseText("", "GET /repos/o/r"), null);
});

test("reports non-JSON response previews without raw SyntaxError text", () => {
  assert.throws(
    () => parseJsonResponseText("<!DOCTYPE html><title>Bad Gateway</title>", "GET /repos/o/r (502)"),
    (error) => {
      assert.equal(error instanceof NonJsonResponseError, true);
      assert.equal(error.name, "NonJsonResponseError");
      assert.match(error.message, /GET \/repos\/o\/r \(502\) returned a non-JSON response/);
      assert.match(error.preview, /<!DOCTYPE html>/);
      return true;
    },
  );
});

test("round-trips hidden state metadata", () => {
  const state = {
    version: 1,
    createdAt: "2026-04-26T10:00:00Z",
    updatedAt: "2026-04-26T10:01:00Z",
    statusHead: "abc123",
    bootstrap: { status: "closed" },
    activeMarker: null,
    history: [],
  };

  assert.deepEqual(parseStateCommentBody(buildStateCommentBody(state)), state);
});

test("ignores malformed hidden state and marker JSON or schema", () => {
  const validStateBody = buildStateCommentBody({
    version: 1,
    createdAt: "2026-04-26T10:00:00Z",
    updatedAt: "2026-04-26T10:01:00Z",
    statusHead: "abc123",
    bootstrap: { status: "closed" },
    activeMarker: null,
    history: [],
  });
  const stateBody = validStateBody.replace('"version": 1', '"version":');
  const markerBody = buildMarkerCommentBody({
    headSha: "abc123",
    runUrl: "https://example.invalid/runs/1",
    runId: "1",
    runAttempt: "1",
    attempt: 1,
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
  }).replace('"version": 1', '"version":');
  const schemaMalformedStateBodies = [
    validStateBody.replace('"history": []', '"history": {}'),
    validStateBody.replace('"history": []', '"history": [{}]'),
    validStateBody.replace('"activeMarker": null', '"activeMarker": {}'),
    validStateBody.replace('"activeMarker": null', '"activeMarker": []'),
    `<!-- ${STATE_MARKER}\n[]\n-->`,
  ];

  assert.equal(parseStateCommentBody(stateBody), null);
  assert.equal(parseMarkerCommentBody(markerBody), null);
  for (const schemaMalformedStateBody of schemaMalformedStateBodies) {
    assert.equal(parseStateCommentBody(schemaMalformedStateBody), null);
    assert.equal(
      findLatestTrustedStateComment([
        {
          id: 1,
          body: schemaMalformedStateBody,
          user: { login: "github-actions[bot]" },
        },
      ]),
      null,
    );
  }
});

test("validates persisted marker scheduling fields without requiring legacy defaults", () => {
  const stateBase = {
    version: 1,
    createdAt: "2026-04-26T10:00:00Z",
    updatedAt: "2026-04-26T10:01:00Z",
    statusHead: "abc123",
    bootstrap: { status: "closed" },
    history: [],
  };
  const markerBase = {
    version: 1,
    id: "1",
    headSha: "abc123",
    createdAt: "2026-04-26T10:00:30Z",
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
  };

  assert.notEqual(
    parseStateCommentBody(
      buildStateCommentBody({
        ...stateBase,
        activeMarker: markerBase,
      }),
    ),
    null,
  );
  assert.notEqual(
    parseStateCommentBody(
      buildStateCommentBody({
        ...stateBase,
        activeMarker: null,
        history: [{
          ...markerBase,
          state: "missed_ack",
          outcome: "missed_ack",
          closedAt: "2026-04-26T10:01:00Z",
        }],
      }),
    ),
    null,
  );

  const invalidOverrides = [
    { createdAt: "1" },
    { createdAt: "2026-02-30T10:00:00Z" },
    { state: "typo" },
    { outcome: "typo" },
    { ackDeadlineAt: "corrupt" },
    { resultDeadlineAt: "corrupt" },
    { nextRetryAt: "corrupt" },
    { headStartedAt: "corrupt" },
    { maxWaitDeadlineAt: "corrupt" },
    { closedAt: "corrupt" },
    { ackTimeoutSeconds: 0 },
    { ackTimeoutSeconds: "300" },
    { attempt: 0 },
    { timedOutAfterSeconds: -1 },
  ];
  for (const override of invalidOverrides) {
    assert.equal(
      parseStateCommentBody(
        buildStateCommentBody({
          ...stateBase,
          activeMarker: { ...markerBase, ...override },
        }),
      ),
      null,
    );
    assert.equal(
      parseStateCommentBody(
        buildStateCommentBody({
          ...stateBase,
          activeMarker: null,
          history: [{
            ...markerBase,
            state: "missed_ack",
            outcome: "missed_ack",
            ...override,
          }],
        }),
      ),
      null,
    );
  }

  const malformedMarkerComment = buildMarkerCommentBody({
    ...markerBase,
    maxWaitDeadlineAt: "corrupt",
  });
  assert.equal(parseMarkerCommentBody(malformedMarkerComment), null);
  assert.equal(
    parseMarkerCommentBody(buildMarkerCommentBody({ ...markerBase, state: "typo" })),
    null,
  );
  assert.notEqual(
    parseMarkerCommentBody(buildMarkerCommentBody({ ...markerBase, state: "state_lost" })),
    null,
  );

  assert.equal(
    parseStateCommentBody(
      buildStateCommentBody({
        ...stateBase,
        bootstrap: { status: "typo" },
        activeMarker: null,
      }),
    ),
    null,
  );
  assert.equal(
    parseStateCommentBody(
      buildStateCommentBody({
        ...stateBase,
        activeMarker: null,
        lastStatus: {
          headSha: "abc123",
          state: "typo",
          updatedAt: "2026-04-26T10:01:00Z",
        },
      }),
    ),
    null,
  );

  const validMarkerComment = buildMarkerCommentBody(markerBase);
  for (const createdAt of ["1", "2026-02-30T10:00:00Z"]) {
    assert.equal(
      markerFromComment({
        id: 1,
        body: validMarkerComment,
        created_at: createdAt,
      }),
      null,
    );
  }
});

test("normalizes legacy finding ID arrays into a bounded deterministic audit summary", () => {
  const findingIds = Array.from(
    { length: 5_000 },
    (_, index) => `thread:thread-${String(index).padStart(5, "0")}`,
  );
  const state = {
    version: 1,
    createdAt: "2026-04-26T10:00:00Z",
    updatedAt: "2026-04-26T10:01:00Z",
    statusHead: "abc123",
    bootstrap: {
      status: "closed",
      currentHeadFindingIds: [...findingIds].reverse(),
    },
    activeMarker: null,
    history: [{
      id: "1",
      headSha: "abc123",
      createdAt: "2026-04-26T09:55:00Z",
      baseline: { plusOne: null, eyes: null },
      state: "failed_findings",
      outcome: "failed_findings",
      currentHeadFindingIds: findingIds,
    }],
  };

  const body = buildStateCommentBody(state);
  const parsed = parseStateCommentBody(body);
  const expectedSummary = summarizeFindingsForState({ ids: findingIds });

  assert.equal(Buffer.byteLength(body, "utf8") <= MAX_STATE_COMMENT_BYTES, true);
  assert.equal("currentHeadFindingIds" in parsed.bootstrap, false);
  assert.equal("currentHeadFindingIds" in parsed.history[0], false);
  assert.deepEqual(parsed.bootstrap.currentHeadFindings, expectedSummary);
  assert.deepEqual(parsed.history[0].currentHeadFindings, expectedSummary);
  assert.equal(parsed.history[0].currentHeadFindings.count, findingIds.length);
  assert.equal(
    parsed.history[0].currentHeadFindings.sampleIds.length,
    MAX_FINDING_ID_SAMPLES,
  );
  assert.match(
    parsed.history[0].currentHeadFindings.idDigest,
    /^sha256:[0-9a-f]{64}$/,
  );
});

test("finding audit digests are independent of evidence ordering", () => {
  const forward = summarizeFindingsForState({
    ids: ["thread:charlie", "thread:alpha", "thread:bravo"],
  });
  const reverse = summarizeFindingsForState({
    ids: ["thread:bravo", "thread:alpha", "thread:charlie"],
  });

  assert.deepEqual(forward, reverse);
  assert.deepEqual(forward.sampleIds, [
    "thread:alpha",
    "thread:bravo",
    "thread:charlie",
  ]);
});

test("rejects state comments above the explicit serialized byte bound", () => {
  assert.throws(
    () => buildStateCommentBody({
      version: 1,
      createdAt: "2026-04-26T10:00:00Z",
      updatedAt: "2026-04-26T10:01:00Z",
      statusHead: "abc123",
      bootstrap: { status: "closed" },
      activeMarker: null,
      history: [],
      auditPadding: "x".repeat(MAX_STATE_COMMENT_BYTES),
    }),
    new RegExp(`maximum is ${MAX_STATE_COMMENT_BYTES}`),
  );
});

test("ignores untrusted state comments", () => {
  const trustedBody = buildStateCommentBody({
    version: 1,
    createdAt: "2026-04-26T10:00:00Z",
    updatedAt: "2026-04-26T10:01:00Z",
    statusHead: "trusted",
    bootstrap: { status: "closed" },
    activeMarker: null,
    history: [],
  });
  const attackerBody = buildStateCommentBody({
    version: 1,
    createdAt: "2026-04-26T10:00:00Z",
    updatedAt: "2026-04-26T10:01:00Z",
    statusHead: "attacker",
    bootstrap: { status: "closed" },
    activeMarker: null,
    history: [],
  });

  const comment = findLatestTrustedStateComment([
    { id: 1, body: trustedBody, user: { login: "github-actions[bot]" } },
    { id: 2, body: attackerBody, user: { login: "octocat" } },
  ]);

  assert.equal(parseStateCommentBody(comment.body).statusHead, "trusted");
});

test("finds the latest trusted marker comment", () => {
  const markerBody = buildMarkerCommentBody({
    headSha: "abc123",
    runUrl: "https://example.invalid/runs/1",
    runId: "1",
    runAttempt: "1",
    attempt: 1,
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
  });

  assert.equal(markerBody.startsWith("@codex review\n\n<!-- codex-review-gate-marker"), true);
  assert.equal(markerBody.includes("[!NOTE]"), false);

  const comment = findLatestTrustedMarkerComment([
    { id: 1, body: markerBody, created_at: "2026-04-26T10:00:00Z", user: { login: "octocat" } },
    {
      id: 2,
      body: markerBody,
      html_url: "https://example.invalid/comments/2",
      created_at: "2026-04-26T10:01:00Z",
      user: { login: "github-actions[bot]" },
    },
  ]);

  assert.deepEqual(markerFromComment(comment), {
    version: 1,
    headSha: "abc123",
    runUrl: "https://example.invalid/runs/1",
    runId: "1",
    runAttempt: "1",
    attempt: 1,
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
    id: "2",
    url: "https://example.invalid/comments/2",
    createdAt: "2026-04-26T10:01:00Z",
  });
});

test("rejects a marker comment with a missing or conflicting schema version", () => {
  const markerBody = buildMarkerCommentBody({
    headSha: "abc123",
    runUrl: "https://example.invalid/runs/1",
    runId: "1",
    runAttempt: "1",
    attempt: 1,
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
  });

  assert.equal(
    parseMarkerCommentBody(markerBody.replace('"version": 1', '"version": 2')),
    null,
  );
  assert.equal(
    parseMarkerCommentBody(markerBody.replace('  "version": 1,\n', "")),
    null,
  );

  const olderValid = {
    id: 1,
    body: markerBody,
    user: { login: "github-actions[bot]" },
  };
  const newerIncompatible = {
    id: 2,
    body: markerBody.replace('"version": 1', '"version": 2'),
    user: { login: "github-actions[bot]" },
  };
  assert.equal(
    findLatestTrustedMarkerComment([olderValid, newerIncompatible]),
    null,
  );
});

test("persists marker recovery fields when present", () => {
  const markerBody = buildMarkerCommentBody({
    headSha: "abc123",
    runUrl: "https://example.invalid/runs/1",
    runId: "1",
    runAttempt: "1",
    attempt: 1,
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
    ackTimeoutSeconds: 300,
    headStartedAt: "2026-04-26T10:00:00Z",
    maxWaitDeadlineAt: "2026-04-26T12:00:00Z",
  });
  const marker = markerFromComment({
    id: 2,
    body: markerBody,
    created_at: "2026-04-26T10:01:00Z",
    user: { login: "github-actions[bot]" },
  });

  assert.equal(marker.ackTimeoutSeconds, 300);
  assert.equal(marker.headStartedAt, "2026-04-26T10:00:00Z");
  assert.equal(marker.maxWaitDeadlineAt, "2026-04-26T12:00:00Z");
});

test("accepts a live-style clean Codex issue-comment artifact with a 10-character commit", () => {
  const artifact = parseCodexIssueCommentArtifact(
    liveCodexIssueComment([
      "Codex Review: Didn't find any major issues. Another round soon, please!",
      "",
      "**Reviewed commit:** `abcdef1234`",
    ].join("\n")),
    { owner: "owner", repo: "repo" },
  );

  assert.deepEqual(artifact, {
    source: "issue-comment",
    id: "101",
    createdAt: "2026-07-23T08:00:00Z",
    carrierCreatedAt: "2026-07-23T08:00:00Z",
    carrierUpdatedAt: "2026-07-23T08:00:00Z",
    revisionAt: "2026-07-23T08:00:00Z",
    edited: false,
    url: "https://github.com/owner/repo/issues/1#issuecomment-101",
    kind: "clean",
    commitRef: "abcdef1234",
    parseDiagnostics: {
      profile: "top-level-clean-issue-comment-v2",
      stage: "complete",
      reasonCode: "accepted",
      commitRefLength: 10,
    },
  });
});

test("opts into the exact v1 Codex receipt envelope without changing legacy defaults", () => {
  const shortShaBody = [
    "Codex Review: Didn't find any major issues. Nice work!",
    "",
    "**Reviewed commit:** `abcdef1234`",
  ].join("\n");
  const fullShaBody = [
    "Codex Review: Didn't find any major issues.",
    "",
    `**Reviewed commit:** \`${FULL_SHA_A}\``,
    "",
    officialCodexDisclosure(),
  ].join("\n");

  for (const [name, body, expectedCommitRef] of [
    ["short SHA", shortShaBody, "abcdef1234"],
    ["full SHA and official disclosure", fullShaBody, FULL_SHA_A],
  ]) {
    const rawBody = codexReviewReceiptEnvelope(body);
    const comment = liveCodexIssueComment(rawBody, {
      id: 102,
      created_at: "2026-07-23T08:00:00Z",
      updated_at: "2026-07-23T08:00:00Z",
    });
    assert.equal(parseCodexIssueCommentArtifact(comment), null, `${name}: legacy default`);
    assert.equal(parseCodexIssueCommentArtifact(comment, {
      allowKnownReceiptEnvelope: false,
    }), null, `${name}: explicit legacy default`);

    const artifact = parseCodexIssueCommentArtifact(comment, {
      owner: "owner",
      repo: "repo",
      allowKnownReceiptEnvelope: true,
    });
    assert.equal(artifact.kind, "clean", name);
    assert.equal(artifact.commitRef, expectedCommitRef, name);
    assert.equal(artifact.id, "102", name);
    assert.equal(artifact.createdAt, "2026-07-23T08:00:00Z", name);
    assert.equal(artifact.revisionAt, "2026-07-23T08:00:00Z", name);
    assert.equal(comment.body, rawBody, `${name}: preserve the raw carrier body`);
  }

  const crlfBody = codexReviewReceiptEnvelope(shortShaBody)
    .replace(/\n/g, "\r\n");
  const crlfArtifact = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(crlfBody),
    { allowKnownReceiptEnvelope: true },
  );
  assert.equal(crlfArtifact.kind, "clean");
  assert.equal(crlfArtifact.commitRef, "abcdef1234");

  const malformedBodies = [
    ["unknown version", `<!-- codex-review-receipt:v2 -->\n\n${shortShaBody}`],
    ["malformed marker", `<!-- codex-review-receipt:v1-->\n\n${shortShaBody}`],
    ["missing blank-line boundary", `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n${shortShaBody}`],
    [
      "duplicate envelope",
      `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${shortShaBody}`,
    ],
    ["marker only", CODEX_REVIEW_RECEIPT_ENVELOPE_V1],
    [
      "misplaced envelope",
      [
        "Codex Review: Didn't find any major issues.",
        "",
        CODEX_REVIEW_RECEIPT_ENVELOPE_V1,
        "",
        "**Reviewed commit:** `abcdef1234`",
      ].join("\n"),
    ],
  ];
  for (const [name, body] of malformedBodies) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body),
      { allowKnownReceiptEnvelope: true },
    );
    assert.notEqual(artifact?.kind, "clean", name);
  }
});

test("receipt envelopes preserve wrapped finding, failure, and provenance semantics", () => {
  const finding = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(codexReviewReceiptEnvelope([
      "### 💡 Codex Review",
      "",
      `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/lib.mjs#L12-L14`,
    ].join("\n"))),
    {
      owner: "owner",
      repo: "repo",
      allowKnownReceiptEnvelope: true,
    },
  );
  assert.equal(finding.kind, "finding");
  assert.equal(finding.headSha, FULL_SHA_A);
  assert.equal(finding.findingCount, 1);

  const serviceFailureBody = [
    "Codex Review: Something went wrong. Try again later by commenting “@codex review”.",
    "",
    "```",
    "Unknown error",
    "```",
    "",
    officialCodexDisclosure(),
  ].join("\n");
  const serviceFailure = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(codexReviewReceiptEnvelope(serviceFailureBody)),
    {
      allowKnownReceiptEnvelope: true,
      allowKnownServiceFailure: true,
    },
  );
  assert.equal(serviceFailure.kind, "provider-failure");

  const cleanWithFinding = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(codexReviewReceiptEnvelope([
      "Codex Review: Didn't find any major issues.",
      "",
      "**Reviewed commit:** `abcdef1234`",
      "",
      "- [P1] this is still a finding",
    ].join("\n"))),
    { allowKnownReceiptEnvelope: true },
  );
  assert.equal(cleanWithFinding.kind, "malformed");
  assert.equal(cleanWithFinding.parseDiagnostics.reasonCode, "finding_signal");

  const wrongApp = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(codexReviewReceiptEnvelope([
      "Codex Review: Didn't find any major issues.",
      "",
      "**Reviewed commit:** `abcdef1234`",
    ].join("\n")), {
      performed_via_github_app: { slug: "other-app" },
    }),
    { allowKnownReceiptEnvelope: true },
  );
  assert.equal(wrongApp.kind, "malformed");
  assert.match(wrongApp.reason, /not bound to chatgpt-codex-connector/u);

  const wrongAuthor = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(codexReviewReceiptEnvelope([
      "Codex Review: Didn't find any major issues.",
      "",
      "**Reviewed commit:** `abcdef1234`",
    ].join("\n")), {
      user: { login: "joey", type: "User" },
    }),
    { allowKnownReceiptEnvelope: true },
  );
  assert.equal(wrongAuthor, null);

  const editedBody = codexReviewReceiptEnvelope([
    "Codex Review: Didn't find any major issues.",
    "",
    "**Reviewed commit:** `abcdef1234`",
  ].join("\n"));
  const editedComment = liveCodexIssueComment(editedBody, {
    updated_at: "2026-07-23T08:02:00Z",
  });
  const edited = parseCodexIssueCommentArtifact(editedComment, {
    allowKnownReceiptEnvelope: true,
  });
  assert.equal(edited.kind, "clean");
  assert.equal(edited.edited, true);
  assert.equal(edited.revisionAt, "2026-07-23T08:02:00Z");
  assert.equal(editedComment.body, editedBody);
});

test("V2 boundary-comment projection strips only complete outer HTML comments", () => {
  const project = (body) => projectCodexBodyForGrammar(body, {
    allowBoundaryComments: true,
  });

  for (const body of [
    "<!-- one -->visible<!-- two -->",
    "<!-- one -->\n\n<!-- two\nmultiline -->\r\nvisible\r\n<!-- three -->",
    "<!-- one --><!-- two -->visible<!-- three --><!-- four -->",
  ]) {
    assert.equal(project(body), "visible");
  }

  for (const body of [
    ["visible <!-- interior --> text", "visible <!-- interior --> text"],
    ["`<!-- inline example -->`", "`<!-- inline example -->`"],
    ["```html\n<!-- fenced example -->\n```", "```html\n<!-- fenced example -->\n```"],
    ["\\<!-- escaped example -->", "\\<!-- escaped example -->"],
    ["> <!-- quoted example -->", "> <!-- quoted example -->"],
    ["    <!-- indented example -->", "<!-- indented example -->"],
    ["\t<!-- tab-indented example -->", "<!-- tab-indented example -->"],
    [
      "visible\n<!-- hidden -->\n    <!-- visible indented code -->",
      "visible\n<!-- hidden -->\n    <!-- visible indented code -->",
    ],
    [
      "visible\n<!-- hidden -->\n\t<!-- visible tab-indented code -->",
      "visible\n<!-- hidden -->\n\t<!-- visible tab-indented code -->",
    ],
    ["<!-- incomplete comment", "<!-- incomplete comment"],
    ["<!--\n```\n-->\n<!-- second -->\nvisible", "visible"],
  ]) {
    assert.equal(project(body[0]), body[1], body[0]);
  }
});

test("V2 boundary comments preserve finding and clean parser classifications only by projection", () => {
  const findingBody = [
    "### 💡 Codex Review",
    "",
    `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/lib.mjs#L12-L14`,
  ].join("\n");
  const review = liveCodexReview({
    state: "COMMENTED",
    commit_id: FULL_SHA_A,
    body: `<!-- codex-code-review-finding:v1 -->\n\n${findingBody}`,
  });

  assert.equal(parseCodexReviewArtifact(review, {
    owner: "owner",
    repo: "repo",
    allowShortCommitRefs: true,
    allowKnownReceiptEnvelope: true,
  }).kind, "malformed", "legacy/default parsing does not strip arbitrary comments");

  const projectedFinding = parseCodexReviewArtifact(review, {
    owner: "owner",
    repo: "repo",
    allowShortCommitRefs: true,
    allowKnownReceiptEnvelope: true,
    allowBoundaryComments: true,
  });
  assert.equal(projectedFinding.kind, "finding");
  assert.equal(projectedFinding.headSha, FULL_SHA_A);
  assert.equal(projectedFinding.findingCount, 1);

  const cleanBody = `Coverage: \`${FULL_SHA_A}\`.\n\nNo findings.`;
  const cleanReview = liveCodexReview({
    body: `<!-- arbitrary\nmultiline wrapper -->\n${cleanBody}\n<!-- trailing -->`,
  });
  const cleanArtifact = parseCodexReviewArtifact(cleanReview, {
    owner: "owner",
    repo: "repo",
    allowShortCommitRefs: true,
    allowKnownReceiptEnvelope: true,
    allowBoundaryComments: true,
  });
  assert.equal(cleanArtifact.kind, "clean");
  assert.equal(cleanArtifact.headSha, FULL_SHA_A);

  const visibleClean = `Codex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${FULL_SHA_A}\``;
  const options = { allowBoundaryComments: true, allowShortCommitRefs: true };
  for (const body of [
    visibleClean,
    `<!-- arbitrary -->${visibleClean}<!-- tail -->`,
    `\uFEFF\u00A0<!-- metadata \`${FULL_SHA_B}\` -->\r\n${visibleClean}\r\n<!-- multiline\nmetadata -->\u00A0`,
    codexReviewReceiptEnvelope(visibleClean),
  ]) {
    const comment = liveCodexIssueComment(body);
    const result = parseCodexIssueCommentArtifact(comment, options);
    assert.equal(result.kind, "clean");
    assert.equal(result.commitRef, FULL_SHA_A);
    assert.equal(comment.body, body, "projection never edits the carrier");
  }
  for (const body of [
    `<!-- header -->${visibleClean}\n- [P1] Visible finding.<!-- footer -->`,
    `<!-- header -->${visibleClean}\n**Reviewed commit:** \`${FULL_SHA_B}\`<!-- footer -->`,
    `<!-- incomplete\n${visibleClean}`,
    `\`\`\`markdown\n<!-- header -->${visibleClean}\n\`\`\``,
    `<!-- \`${FULL_SHA_A}\` -->Codex Review: Didn't find any major issues.<!-- tail -->`,
  ]) {
    assert.notEqual(parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body), options,
    )?.kind, "clean", body);
  }
});

test("recognizes only the opt-in closed Codex provider service-failure grammar", () => {
  const body = [
    "Codex Review: Something went wrong. Try again later by commenting “@codex review”.",
    "",
    "```",
    "Unknown error",
    "```",
    "",
    officialCodexDisclosure(),
  ].join("\n");
  const comment = liveCodexIssueComment(body);

  assert.equal(parseCodexIssueCommentArtifact(comment).kind, "malformed");

  const artifact = parseCodexIssueCommentArtifact(comment, {
    owner: "owner",
    repo: "repo",
    allowKnownServiceFailure: true,
  });
  assert.deepEqual(artifact, {
    source: "issue-comment",
    id: "101",
    createdAt: "2026-07-23T08:00:00Z",
    carrierCreatedAt: "2026-07-23T08:00:00Z",
    carrierUpdatedAt: "2026-07-23T08:00:00Z",
    revisionAt: "2026-07-23T08:00:00Z",
    edited: false,
    url: "https://github.com/owner/repo/issues/1#issuecomment-101",
    kind: "provider-failure",
    reason: "recognized Codex provider service failure",
  });

  const rejected = [
    ["missing disclosure", body.slice(0, body.indexOf("\n\n<details>"))],
    ["unknown error prose", body.replace("Unknown error", "Unknown error: 503")],
    ["finding-shaped content", body.replace("Unknown error", "Unknown error\n- [P1] fix this")],
    ["extra link", body.replace("Unknown error", "Unknown error\nhttps://example.invalid/finding")],
    ["extra prose", body.replace("```\n\n<details>", "```\n\nUnexpected detail\n\n<details>")],
    ["changed disclosure", body.replace("If Codex has suggestions", "Codex found a concern")],
  ];
  for (const [name, rejectedBody] of rejected) {
    assert.notEqual(parseCodexIssueCommentArtifact(
      liveCodexIssueComment(rejectedBody),
      { allowKnownServiceFailure: true },
    )?.kind, "provider-failure", name);
  }

  assert.notEqual(parseCodexIssueCommentArtifact(
    comment,
    { allowKnownServiceFailure: true, botLogins: new Set(["other[bot]"]) },
  )?.kind, "provider-failure", "wrong Bot login");
  assert.notEqual(parseCodexIssueCommentArtifact(
    liveCodexIssueComment(body, {
      user: { login: "other[bot]", type: "Bot" },
    }),
    {
      allowKnownServiceFailure: true,
      botLogins: new Set(["other[bot]"]),
    },
  )?.kind, "provider-failure", "non-official configured Bot login");
  assert.notEqual(parseCodexIssueCommentArtifact(
    liveCodexIssueComment(body, {
      performed_via_github_app: { slug: "other-app" },
    }),
    { allowKnownServiceFailure: true },
  )?.kind, "provider-failure", "wrong GitHub App");
});

test("binds both issue-comment carrier timestamps and orders the artifact by updated_at", () => {
  const body = [
    "Codex Review: Didn't find any major issues.",
    "",
    "**Reviewed commit:** `abcdef1234`",
  ].join("\n");
  const edited = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(body, {
      id: 101,
      created_at: "2026-07-23T08:00:00Z",
      updated_at: "2026-07-23T08:10:00Z",
    }),
    { owner: "owner", repo: "repo" },
  );
  const laterCreatedButEarlierRevision = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(body, {
      id: 102,
      created_at: "2026-07-23T08:05:00Z",
      updated_at: "2026-07-23T08:05:00Z",
    }),
    { owner: "owner", repo: "repo" },
  );

  assert.deepEqual(edited, {
    source: "issue-comment",
    id: "101",
    createdAt: "2026-07-23T08:10:00Z",
    carrierCreatedAt: "2026-07-23T08:00:00Z",
    carrierUpdatedAt: "2026-07-23T08:10:00Z",
    revisionAt: "2026-07-23T08:10:00Z",
    edited: true,
    url: "https://github.com/owner/repo/issues/1#issuecomment-101",
    kind: "clean",
    commitRef: "abcdef1234",
    parseDiagnostics: {
      profile: "top-level-clean-issue-comment-v2",
      stage: "complete",
      reasonCode: "accepted",
      commitRefLength: 10,
    },
  });
  assert.deepEqual(
    sortCodexArtifactsNewestFirst([laterCreatedButEarlierRevision, edited])
      .map((artifact) => artifact.id),
    ["101", "102"],
  );
});

test("fails closed on invalid issue-comment carrier revision timestamps", () => {
  const body = [
    "Codex Review: Didn't find any major issues.",
    "",
    "**Reviewed commit:** `abcdef1234`",
  ].join("\n");
  const cases = [
    {
      name: "missing created_at",
      overrides: { created_at: undefined },
      expectedError: "invalid Codex issue-comment creation time: ",
    },
    {
      name: "noncanonical created_at",
      overrides: { created_at: "1" },
      expectedError: "invalid Codex issue-comment creation time: 1",
    },
    {
      name: "impossible created_at",
      overrides: { created_at: "2026-02-30T10:00:00Z" },
      expectedError:
        "invalid Codex issue-comment creation time: 2026-02-30T10:00:00Z",
    },
    {
      name: "missing updated_at",
      overrides: { updated_at: undefined },
      expectedError: "invalid Codex issue-comment revision time: ",
    },
    {
      name: "noncanonical updated_at",
      overrides: { updated_at: "1" },
      expectedError: "invalid Codex issue-comment revision time: 1",
    },
    {
      name: "impossible updated_at",
      overrides: { updated_at: "2026-02-30T10:00:00Z" },
      expectedError:
        "invalid Codex issue-comment revision time: 2026-02-30T10:00:00Z",
    },
    {
      name: "updated_at precedes created_at",
      overrides: {
        created_at: "2026-07-23T08:01:00Z",
        updated_at: "2026-07-23T08:00:00Z",
      },
      expectedError:
        "Codex issue-comment revision time precedes its creation time",
    },
  ];

  for (const { name, overrides, expectedError } of cases) {
    const carrier = liveCodexIssueComment(body, overrides);
    const artifact = parseCodexIssueCommentArtifact(
      carrier,
      { owner: "owner", repo: "repo" },
    );

    assert.equal(artifact.kind, "clean", name);
    assert.equal(artifact.orderingError, expectedError, name);
    assert.equal(artifact.carrierCreatedAt, carrier.created_at || "", name);
    assert.equal(artifact.carrierUpdatedAt, carrier.updated_at || "", name);
    assert.equal(
      artifact.revisionAt,
      (carrier.updated_at || carrier.created_at || ""),
      name,
    );
  }
});

test("requires canonical positive integer IDs for provider terminal artifacts", () => {
  const invalidIds = [
    undefined,
    null,
    0,
    -1,
    1.5,
    "101",
    Number.MAX_SAFE_INTEGER + 1,
  ];

  for (const id of invalidIds) {
    const comment = liveCodexIssueComment([
      "Codex Review: Didn't find any major issues.",
      "",
      "**Reviewed commit:** `abcdef1234`",
    ].join("\n"), { id });
    const review = liveCodexReview({ id });
    for (const artifact of [
      parseCodexIssueCommentArtifact(comment, { owner: "owner", repo: "repo" }),
      parseCodexReviewArtifact(review, { owner: "owner", repo: "repo" }),
    ]) {
      assert.equal(artifact.kind, "malformed", String(id));
      assert.match(artifact.reason, /valid positive integer id/);
    }
  }
});

test("accepts known benign clean tagline stems with one final punctuation mark", () => {
  const stems = [
    "Nice work",
    "Chef's kiss",
    "What shall we delve into next",
    "Already looking forward to the next diff",
    "Keep them coming",
    "Swish",
    "Another round soon, please",
    "Breezy",
    "Can't wait for the next one",
    "More of your lovely PRs please",
    "Bravo",
    "Keep it up",
    "Delightful",
    "Hooray",
    "You're on a roll",
  ];

  for (const stem of stems) {
    for (const punctuation of [".", "!", "?"]) {
      const tagline = `${stem}${punctuation}`;
      const artifact = parseCleanTagline(tagline, { disclosure: true });
      assert.equal(artifact.kind, "clean", tagline);
    }
  }

  for (const tagline of [
    "Keep them coming!",
    "Another round soon, please.",
  ]) {
    assert.equal(parseCleanTagline(tagline).kind, "clean", tagline);
  }
});

test("accepts exact shortcodes and bounded RGI emoji presentation", () => {
  for (const tagline of [
    ":rocket:",
    ":tada:",
    ":+1:",
    "🚀",
    "🚀🎉",
    "🚀 🎉",
    "👩🏽‍💻 🏳️‍🌈 ❤️‍🔥 1️⃣",
    "🚀".repeat(8),
    Array(8).fill("🚀").join(" "),
  ]) {
    assert.equal(parseCleanTagline(tagline).kind, "clean", tagline);
  }
});

test("enforces clean tagline separator, trimming, and one-line structure", () => {
  const invalidFirstLines = [
    "Codex Review: Didn't find any major issues. ",
    "Codex Review: Didn't find any major issues.  Nice work!",
    "Codex Review: Didn't find any major issues.\tNice work!",
    "Codex Review: Didn't find any major issues.\u00A0Nice work!",
    "Codex Review: Didn't find any major issues. Nice work! ",
    "Codex Review: Didn't find any major issues. Nice\u00A0work!",
    "Codex Review: Didn't find any major issues. Nice\u2003work!",
    "Codex Review: Didn't find any major issues. Nice work!\nSecond line",
  ];

  for (const firstLine of invalidFirstLines) {
    assert.equal(
      parseCleanIssueCommentFirstLine(firstLine).kind,
      "malformed",
      JSON.stringify(firstLine),
    );
  }
});

test("rejects oversized and over-budget clean taglines", () => {
  const oversized = "a".repeat(161);
  assert.equal(oversized.length, 161);
  assert.equal(parseCleanTagline(oversized).kind, "malformed");
  assert.equal(parseCleanTagline("🚀".repeat(9)).kind, "malformed");
});

test("rejects non-RGI or noncanonical emoji presentation", () => {
  for (const tagline of [
    "🚀  🎉",
    "🚀\u00A0🎉",
    "😀‍😀",
    "❤︎‍🔥",
    "🚀 Great work!",
    ":rocket:!",
    ":smile:",
  ]) {
    assert.equal(
      parseCleanTagline(tagline).kind,
      "malformed",
      JSON.stringify(tagline),
    );
  }
});

test("rejects unknown prose and non-template presentation content", () => {
  for (const tagline of [
    "Investigate parser.",
    "Critical vulnerability exists!",
    "Fantastic work!",
    "Update complete!",
    "Excellent—what's next?",
    "太棒了！",
    "Nice work",
    "Nice work!!",
    "nice work!",
    "Keep them coming…",
    "Please fix the parser.",
    "One issue remains.",
    "**Nice work!**",
    "<strong>Nice work!</strong>",
    "[Nice work!](https://example.com)",
    "See https://example.com.",
    "See example.com/docs.",
    "`Nice work!`",
    "@codex review",
    "Coverage: `parser`.",
    "Reviewed commit: abcdef1234.",
    "No findings.",
  ]) {
    assert.equal(parseCleanTagline(tagline).kind, "malformed", tagline);
  }
});

test("accepts a CRLF clean issue comment with the official disclosure", () => {
  const artifact = parseCodexIssueCommentArtifact(
    liveCodexIssueComment([
      "Codex Review: Didn't find any major issues. Nice work!",
      "",
      "**Reviewed commit:** `abcdef1234`",
      "",
      officialCodexDisclosure(),
    ].join("\n").replace(/\n/g, "\r\n")),
    { owner: "owner", repo: "repo" },
  );

  assert.equal(artifact.kind, "clean");
  assert.equal(artifact.commitRef, "abcdef1234");
});

test("accepts the PR 215 Codex disclosure and explicit whitespace variants", () => {
  const separator = "Codex Review: Didn't find any major issues. Delightful!";
  const commitMarker = "**Reviewed commit:** `4acd56e77a`";
  const variants = [
    pr215OfficialCodexDisclosure(),
    pr215OfficialCodexDisclosure()
      .replace("<details> <summary>ℹ️ About Codex in GitHub</summary>", "<details>\n  <summary>About Codex in GitHub</summary>")
      .replace("<br/>", "<br />")
      .replace(/\n/g, "\r\n"),
    pr215OfficialCodexDisclosure()
      .replace("<details> <summary>ℹ️ About Codex in GitHub</summary>", "<details><summary>ℹ About Codex in GitHub</summary>")
      .replace("<br/>", ""),
  ];

  for (const disclosure of variants) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment([
        separator,
        "",
        "",
        commitMarker,
        "",
        "",
        disclosure,
      ].join("\n")),
      { owner: "owner", repo: "repo", allowShortCommitRefs: true },
    );

    assert.equal(artifact.kind, "clean");
    assert.equal(artifact.commitRef, "4acd56e77a");
    assert.deepEqual(artifact.parseDiagnostics, {
      profile: "top-level-clean-issue-comment-v2",
      stage: "complete",
      reasonCode: "accepted",
      disclosureProfile: "official-codex-disclosure-v1",
      commitRefLength: 10,
    });
  }
});

test("rejects quoted, fenced, duplicated, open, or extended Codex disclosures", () => {
  const cleanStart = [
    "Codex Review: Didn't find any major issues. Nice work!",
    "",
    "**Reviewed commit:** `abcdef1234`",
    "",
  ];
  const footer = pr215OfficialCodexDisclosure();
  const malformedFooters = [
    "> " + footer.replace(/\n/g, "\n> "),
    ["```html", footer, "```"].join("\n"),
    footer.replace("<details> ", '<details class="extra"> '),
    footer.replace("</details>", ""),
    footer.replace("</details>", "<details>\n</details>\n</details>"),
    footer.replace("<summary>ℹ️ About Codex in GitHub</summary>", "<summary>ℹ️ About Codex in GitHub</summary>\n<summary>About Codex in GitHub</summary>"),
    footer.replace("</details>", "</details>\nPlease fix this."),
    footer.replace("Try commenting", "Please fix this. Try commenting"),
  ];

  for (const badFooter of malformedFooters) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment([...cleanStart, badFooter].join("\n")),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", badFooter.slice(0, 80));
    assert.equal(artifact.parseDiagnostics.stage, "disclosure");
    assert.equal(artifact.parseDiagnostics.reasonCode, "disclosure_invalid");
  }

  const findingInsideDisclosure = parseCodexIssueCommentArtifact(
    liveCodexIssueComment([
      ...cleanStart,
      footer.replace(
        "If Codex has suggestions, it will comment; otherwise it will react with 👍.",
        "### 💡 Codex Review\n\nIf Codex has suggestions, it will comment; otherwise it will react with 👍.",
      ),
    ].join("\n")),
    { owner: "owner", repo: "repo" },
  );
  assert.equal(findingInsideDisclosure.kind, "malformed");
  assert.deepEqual(findingInsideDisclosure.parseDiagnostics, {
    profile: "top-level-clean-issue-comment-v2",
    stage: "finding-signal",
    reasonCode: "finding_signal",
  });
});

test("requires a unique top-level reviewed-commit marker", () => {
  const lead = "Codex Review: Didn't find any major issues.";
  const cases = [
    [lead, "", "> **Reviewed commit:** `abcdef1234`"],
    [lead, "", "```text", "**Reviewed commit:** `abcdef1234`", "```"],
    [lead, "", "**Reviewed commit:** `abcdef1234`", "", "**Reviewed commit:** `abcdef1234`"],
  ];

  for (const lines of cases) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(lines.join("\n")),
      { owner: "owner", repo: "repo", allowShortCommitRefs: true },
    );
    assert.equal(artifact.kind, "malformed");
    assert.deepEqual(artifact.parseDiagnostics, {
      profile: "top-level-clean-issue-comment-v2",
      stage: "reviewed-commit",
      reasonCode: "reviewed_commit_marker_invalid",
    });
  }
});

test("rejects contradictory or schema-drift content embedded in clean issue comments", () => {
  const cases = [
    [
      "Codex Review: Didn't find any major issues. Another round soon, please!",
      "",
      "**Reviewed commit:** `abcdef1234`",
      "",
      "### 💡 Codex Review",
    ].join("\n"),
    [
      "Codex Review: Didn't find any major issues. Breezy!",
      "",
      "**Reviewed commit:** `abcdef1234`",
      "",
      `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/core.mjs`,
    ].join("\n"),
    [
      "Codex Review: Didn't find any major issues. Please fix the parser.",
      "",
      "**Reviewed commit:** `abcdef1234`",
    ].join("\n"),
    [
      "Codex Review: Didn't find any major issues. Chef's kiss.",
      "",
      "**Reviewed commit:** `abcdef1234`",
      "",
      officialCodexDisclosure().replace("</details>", "Please fix this.\n</details>"),
    ].join("\n"),
  ];

  for (const body of cases) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed");
  }

  const findingPriority = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(cases[0]),
    { owner: "owner", repo: "repo" },
  );
  assert.equal(
    findingPriority.reason,
    "clean Codex issue comment contains finding-formatted content",
  );
});

test("rejects official Codex issue comments with missing or wrong REST identity fields", () => {
  const body = [
    "Codex Review: Didn't find any major issues.",
    "",
    "**Reviewed commit:** `abcdef1234`",
  ].join("\n");
  const cases = [
    {
      name: "missing Bot type",
      overrides: {
        user: { login: "chatgpt-codex-connector[bot]" },
      },
      reason: /author is not a Bot/,
    },
    {
      name: "wrong Bot type",
      overrides: {
        user: { login: "chatgpt-codex-connector[bot]", type: "User" },
      },
      reason: /author is not a Bot/,
    },
    {
      name: "missing GitHub App",
      overrides: {
        performed_via_github_app: undefined,
      },
      reason: /is not bound to chatgpt-codex-connector/,
    },
    {
      name: "wrong GitHub App",
      overrides: {
        performed_via_github_app: { slug: "other-app" },
      },
      reason: /is not bound to chatgpt-codex-connector/,
    },
  ];

  for (const { name, overrides, reason } of cases) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body, overrides),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", name);
    assert.match(artifact.reason, reason, name);
  }
});

test("accepts exact 7-40-character clean issue-comment commit markers", () => {
  const parseMarker = (commitRef) => parseCodexIssueCommentArtifact(
    liveCodexIssueComment([
      "Codex Review: Didn't find any major issues.",
      "",
      `**Reviewed commit:** \`${commitRef}\``,
    ].join("\n")),
    { owner: "owner", repo: "repo", allowShortCommitRefs: true },
  );

  for (const length of [6, 41]) {
    const artifact = parseMarker("a".repeat(length));
    assert.equal(artifact.kind, "malformed", `commit marker length ${length}`);
    assert.equal(
      artifact.reason,
      "clean Codex issue comment must contain exactly one Reviewed commit marker",
      `commit marker length ${length}`,
    );
  }

  for (const length of Array.from({ length: 34 }, (_, index) => index + 7)) {
    const artifact = parseMarker("a".repeat(length));
    assert.equal(artifact.kind, "clean", `commit marker length ${length}`);
    assert.equal(artifact.commitRef, "a".repeat(length), `commit marker length ${length}`);
  }

  assert.deepEqual(parseMarker(FULL_SHA_A), {
    source: "issue-comment",
    id: "101",
    createdAt: "2026-07-23T08:00:00Z",
    carrierCreatedAt: "2026-07-23T08:00:00Z",
    carrierUpdatedAt: "2026-07-23T08:00:00Z",
    revisionAt: "2026-07-23T08:00:00Z",
    edited: false,
    url: "https://github.com/owner/repo/issues/1#issuecomment-101",
    kind: "clean",
    commitRef: FULL_SHA_A,
    parseDiagnostics: {
      profile: "top-level-clean-issue-comment-v2",
      stage: "complete",
      reasonCode: "accepted",
      commitRefLength: 40,
    },
  });
});

test("rejects clean issue comments with missing or conflicting commit markers", () => {
  const missing = parseCodexIssueCommentArtifact(
    liveCodexIssueComment("Codex Review: Didn't find any major issues."),
    { owner: "owner", repo: "repo" },
  );
  const conflicting = parseCodexIssueCommentArtifact(
    liveCodexIssueComment([
      "Codex Review: Didn't find any major issues.",
      "",
      "**Reviewed commit:** `aaaaaaaaaa`",
      "**Reviewed commit:** `bbbbbbbbbb`",
    ].join("\n")),
    { owner: "owner", repo: "repo" },
  );

  for (const artifact of [missing, conflicting]) {
    assert.equal(artifact.kind, "malformed");
    assert.equal(
      artifact.reason,
      "clean Codex issue comment must contain exactly one Reviewed commit marker",
    );
  }

  const splitAcrossLines = parseCodexIssueCommentArtifact(
    liveCodexIssueComment([
      "Codex Review: Didn't find any major issues.",
      "",
      "**Reviewed commit:**",
      "`abcdef1234`",
    ].join("\n")),
    { owner: "owner", repo: "repo" },
  );
  assert.equal(splitAcrossLines.kind, "malformed");

  const inlineTail = parseCodexIssueCommentArtifact(
    liveCodexIssueComment([
      "Codex Review: Didn't find any major issues.",
      "",
      "**Reviewed commit:** `abcdef1234` please fix this",
    ].join("\n")),
    { owner: "owner", repo: "repo" },
  );
  assert.equal(inlineTail.kind, "malformed");

  const missingBlankLine = parseCodexIssueCommentArtifact(
    liveCodexIssueComment([
      "Codex Review: Didn't find any major issues.",
      "**Reviewed commit:** `abcdef1234`",
    ].join("\n")),
    { owner: "owner", repo: "repo" },
  );
  assert.equal(missingBlankLine.kind, "malformed");
});

test("v2 hashless-clean recovery provenance is opt-in and requires closed remainder grammar", () => {
  const lead = "Codex Review: Didn't find any major issues.";
  const validHashlessBody = [lead, "", officialCodexDisclosure()].join("\n");
  const parse = (body, overrides = {}, classifyV2HashlessCleanRecovery = true) =>
    parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body, overrides),
      { owner: "owner", repo: "repo", classifyV2HashlessCleanRecovery },
    );

  const defaultParse = parse(validHashlessBody, {}, false);
  assert.equal(defaultParse.kind, "malformed");
  assert.equal(defaultParse.reason, "clean Codex issue comment must contain exactly one Reviewed commit marker");
  assert.equal(defaultParse.recoveryProvenance, undefined);

  const classified = parse(validHashlessBody);
  assert.equal(classified.kind, "malformed");
  assert.equal(classified.reason, "clean Codex issue comment must contain exactly one Reviewed commit marker");
  assert.equal(
    classified.recoveryProvenance,
    "codex-v2-hashless-clean-closed-grammar-v1",
  );
  assert.deepEqual(classified.parseDiagnostics, {
    profile: "top-level-clean-issue-comment-v2",
    stage: "reviewed-commit",
    reasonCode: "reviewed_commit_marker_invalid",
  });

  const noFooter = parse(`${lead}\n\n`);
  assert.equal(noFooter.kind, "malformed");
  assert.equal(
    noFooter.recoveryProvenance,
    "codex-v2-hashless-clean-closed-grammar-v1",
  );

  const malformedBodies = [
    `${lead}\n${officialCodexDisclosure()}`,
    `${lead}\n\nUnsupported extra prose.`,
    [
      lead,
      "",
      "**Reviewed commit:** `abcdef1234`",
      "",
      "**Reviewed commit:** `abcdef1234`",
    ].join("\n"),
    [lead, "", "**Reviewed commit:**"].join("\n"),
    [lead, "", officialCodexDisclosure().replace("</details>", "Please fix this.\n</details>")].join("\n"),
    [lead, "", "### 💡 Codex Review"].join("\n"),
    [lead, "", "![P1 Badge](https://img.shields.io/badge/P1-red)"].join("\n"),
  ];
  for (const body of malformedBodies) {
    const artifact = parse(body);
    assert.equal(artifact.kind, "malformed", body.slice(0, 100));
    assert.equal(artifact.recoveryProvenance, undefined, body.slice(0, 100));
  }

  const edited = parse(validHashlessBody, {
    updated_at: "2026-07-23T08:00:01Z",
  });
  assert.equal(edited.kind, "malformed");
  assert.equal(edited.recoveryProvenance, undefined);
});

test("classifies noncanonical Codex terminal prefixes as malformed", () => {
  for (const body of [
    "codex review : unsupported terminal format",
    "Codex Review result: unsupported terminal format",
    "### 🤖 Codex Review outcome: unsupported terminal format",
    "Codex Review completed",
  ]) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body),
      { owner: "owner", repo: "repo" },
    );

    assert.equal(artifact.kind, "malformed", body);
    assert.equal(
      artifact.reason,
      "unrecognized Codex terminal issue-comment format",
      body,
    );
  }
});

test("recognizes complete leading emoji graphemes in Codex terminal headings", () => {
  const variants = [
    ["skin-tone modifier", "👍🏽"],
    ["regional-indicator flag", "🇺🇸"],
    ["tag flag", "🏴󠁧󠁢󠁥󠁮󠁧󠁿"],
    ["keycap", "1️⃣"],
    ["variation selector 16", "☀️"],
    ["variation selector 15", "☀︎"],
    ["ZWJ sequence", "👩🏽‍💻"],
  ];

  for (const [name, emoji] of variants) {
    const body = `### ${emoji} Codex Review outcome: unsupported terminal format`;
    assert.deepEqual(
      parseCodexIssueCommentTerminalHeading(body),
      {
        terminalLooking: true,
        progress: false,
      },
      name,
    );
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", name);
    assert.equal(
      artifact.reason,
      "unrecognized Codex terminal issue-comment format",
      name,
    );
  }
});

test("recognizes progress headings after complete leading emoji graphemes", () => {
  for (const emoji of [
    "👍🏽",
    "🇺🇸",
    "🏴󠁧󠁢󠁥󠁮󠁧󠁿",
    "1️⃣",
    "☀️",
    "☀︎",
    "👩🏽‍💻",
  ]) {
    assert.deepEqual(
      parseCodexIssueCommentTerminalHeading(
        `### ${emoji} Codex Review still in progress: run=123`,
      ),
      {
        terminalLooking: true,
        progress: true,
      },
      emoji,
    );
  }
});

test("does not treat a progress first line with a terminal body tail as progress", () => {
  const body = [
    "### 👍🏽 Codex Review in progress",
    "### 💡 Codex Review",
    `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/core.mjs#L12`,
  ].join("\n");

  assert.deepEqual(
    parseCodexIssueCommentTerminalHeading(body),
    {
      terminalLooking: true,
      progress: false,
    },
  );
  const artifact = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(body),
    { owner: "owner", repo: "repo" },
  );
  assert.equal(artifact.kind, "malformed");
});

test("does not let alternate line terminators hide a terminal body tail as progress", () => {
  for (const separator of [
    "\r",
    "\u000B",
    "\u000C",
    "\u0085",
    "\u2028",
    "\u2029",
  ]) {
    const body = [
      "Codex Review in progress: queued",
      "### 💡 Codex Review",
      `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/core.mjs#L12`,
    ].join(separator);
    assert.deepEqual(
      parseCodexIssueCommentTerminalHeading(body),
      {
        terminalLooking: true,
        progress: false,
      },
      JSON.stringify(separator),
    );
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", JSON.stringify(separator));
  }
});

test("fails closed when an emoji-prefixed terminal heading exceeds parser caps", () => {
  for (const body of [
    `### ${"💡".repeat(80)} Codex Review outcome: unsupported`,
    `### ${"👩🏽‍💻".repeat(80)} Codex Review outcome: unsupported`,
    `### ${"🏴󠁧󠁢󠁥󠁮󠁧󠁿".repeat(80)} Codex Review outcome: unsupported`,
  ]) {
    assert.deepEqual(
      parseCodexIssueCommentTerminalHeading(body),
      {
        terminalLooking: true,
        progress: false,
      },
    );
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed");
  }
});

test("fails closed when Markdown heading whitespace exhausts the parser window", () => {
  const body =
    `### ${" ".repeat(510)}💡 Codex Review outcome: unsupported terminal format`;

  assert.deepEqual(
    parseCodexIssueCommentTerminalHeading(body),
    {
      terminalLooking: true,
      progress: false,
    },
  );
  const artifact = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(body),
    { owner: "owner", repo: "repo" },
  );
  assert.equal(artifact.kind, "malformed");
});

test("treats an unknown single heading decorator as terminal-looking malformed", () => {
  for (const decorator of [
    "⟦future-decorator⟧",
    "x".repeat(64),
    "x".repeat(65),
  ]) {
    const body =
      `### ${decorator} Codex Review outcome: unsupported terminal format`;
    assert.deepEqual(
      parseCodexIssueCommentTerminalHeading(body),
      {
        terminalLooking: true,
        progress: false,
      },
      `decorator length ${decorator.length}`,
    );
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(body),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed");
    assert.equal(
      artifact.reason,
      "unrecognized Codex terminal issue-comment format",
    );
  }
});

test("classifies exact official Codex progress as pending audit evidence", () => {
  for (const body of [
    "Codex Review in progress",
    "Codex review still in progress.",
    "### 🤖 Codex Review in progress: run=123 status=queued",
  ]) {
    assert.deepEqual(
      parseCodexIssueCommentArtifact(
        liveCodexIssueComment(body),
        { owner: "owner", repo: "repo" },
      ),
      {
        source: "issue-comment",
        id: "101",
        createdAt: "2026-07-23T08:00:00Z",
        carrierCreatedAt: "2026-07-23T08:00:00Z",
        carrierUpdatedAt: "2026-07-23T08:00:00Z",
        revisionAt: "2026-07-23T08:00:00Z",
        edited: false,
        url: "https://github.com/owner/repo/issues/1#issuecomment-101",
        kind: "pending",
        pendingKind: "progress",
        auditOnly: true,
        reason: "Codex review is in progress",
      },
      body,
    );
  }
});

test("validates exact Bot and App identity before classifying Codex progress", () => {
  const cases = [
    {
      name: "missing Bot type",
      overrides: {
        user: { login: "chatgpt-codex-connector[bot]" },
      },
      reason: "configured Codex issue-comment author is not a Bot",
    },
    {
      name: "wrong Bot type",
      overrides: {
        user: { login: "chatgpt-codex-connector[bot]", type: "User" },
      },
      reason: "configured Codex issue-comment author is not a Bot",
    },
    {
      name: "missing GitHub App",
      overrides: {
        performed_via_github_app: undefined,
      },
      reason: "official Codex issue comment is not bound to chatgpt-codex-connector",
    },
    {
      name: "wrong GitHub App",
      overrides: {
        performed_via_github_app: { slug: "other-app" },
      },
      reason: "official Codex issue comment is not bound to chatgpt-codex-connector",
    },
  ];

  for (const { name, overrides, reason } of cases) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment("Codex Review in progress", overrides),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", name);
    assert.equal(artifact.reason, reason, name);
  }
});

test("validates the provider ID before classifying Codex progress", () => {
  for (const id of [undefined, null, 0, "101"]) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment("Codex Review in progress", { id }),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", String(id));
    assert.equal(
      artifact.reason,
      "Codex issue-comment does not have a valid positive integer id",
      String(id),
    );
  }
});

test("rejects Codex progress with a malformed carrier revision time", () => {
  const cases = [
    {
      name: "missing creation time",
      overrides: { created_at: undefined },
      reason: "invalid Codex issue-comment creation time: ",
    },
    {
      name: "missing revision time",
      overrides: { updated_at: undefined },
      reason: "invalid Codex issue-comment revision time: ",
    },
    {
      name: "invalid revision time",
      overrides: { updated_at: "not-a-timestamp" },
      reason: "invalid Codex issue-comment revision time: not-a-timestamp",
    },
    {
      name: "revision before creation",
      overrides: { updated_at: "2026-07-23T07:59:59Z" },
      reason: "Codex issue-comment revision time precedes its creation time",
    },
  ];

  for (const { name, overrides, reason } of cases) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment("Codex Review in progress", overrides),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", name);
    assert.equal(artifact.reason, reason, name);
  }
});

test("does not ignore unbounded Codex progress metadata", () => {
  const artifact = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(`Codex Review in progress: ${"x".repeat(161)}`),
    { owner: "owner", repo: "repo" },
  );

  assert.equal(artifact.kind, "malformed");
  assert.equal(artifact.reason, "unrecognized Codex terminal issue-comment format");
});

test("accepts an exact-repository full-SHA Codex issue-comment finding", () => {
  const artifact = parseCodexIssueCommentArtifact(
    liveCodexIssueComment([
      "### 💡 Codex Review",
      "",
      `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/lib%20name.rs#L12-L14`,
    ].join("\n")),
    { owner: "owner", repo: "repo" },
  );

  assert.deepEqual(artifact, {
    source: "issue-comment",
    id: "101",
    createdAt: "2026-07-23T08:00:00Z",
    carrierCreatedAt: "2026-07-23T08:00:00Z",
    carrierUpdatedAt: "2026-07-23T08:00:00Z",
    revisionAt: "2026-07-23T08:00:00Z",
    edited: false,
    url: "https://github.com/owner/repo/issues/1#issuecomment-101",
    kind: "finding",
    headSha: FULL_SHA_A,
    samples: ["src/lib name.rs:12"],
    findingCount: 1,
  });
});

test("counts every finding link while bounding displayed samples", () => {
  const links = [1, 2, 3, 4].map(
    (line) => `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/lib.mjs#L${line}`,
  );
  const artifact = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(["### 💡 Codex Review", "", ...links].join("\n")),
    { owner: "owner", repo: "repo" },
  );

  assert.equal(artifact.kind, "finding");
  assert.equal(artifact.findingCount, 4);
  assert.deepEqual(artifact.samples, ["src/lib.mjs:1", "src/lib.mjs:2", "src/lib.mjs:3"]);
});

test("rejects mixed or malformed Codex issue-comment finding links", () => {
  const cases = [
    {
      name: "mixed repository",
      links: [
        `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/one.mjs#L1`,
        `https://github.com/other/repo/blob/${FULL_SHA_A}/src/two.mjs#L2`,
      ],
      reason: "Codex finding link targets a different repository",
    },
    {
      name: "mixed commit",
      links: [
        `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/one.mjs#L1`,
        `https://github.com/owner/repo/blob/${FULL_SHA_B}/src/two.mjs#L2`,
      ],
      reason: "Codex finding links target conflicting commits",
    },
    {
      name: "short commit",
      links: ["https://github.com/owner/repo/blob/abcdef1234/src/one.mjs#L1"],
      reason: "Codex finding must contain only exact full-SHA github.com blob links",
    },
    {
      name: "malformed line anchor",
      links: [`https://github.com/owner/repo/blob/${FULL_SHA_A}/src/one.mjs#Lx`],
      reason: "Codex finding must contain only exact full-SHA github.com blob links",
    },
  ];

  for (const { name, links, reason } of cases) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(["### 💡 Codex Review", "", ...links].join("\n")),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", name);
    assert.equal(artifact.reason, reason, name);
  }
});

test("accepts a Bot-authored clean review bound to a full parent commit", () => {
  assert.deepEqual(
    parseCodexReviewArtifact(liveCodexReview(), { owner: "owner", repo: "repo" }),
    {
      source: "pull-request-review",
      id: "201",
      createdAt: "2026-07-23T08:01:00Z",
      carrierCreatedAt: "2026-07-23T08:01:00Z",
      carrierUpdatedAt: "2026-07-23T08:01:00Z",
      revisionAt: "2026-07-23T08:01:00Z",
      edited: false,
      url: "https://github.com/owner/repo/pull/1#pullrequestreview-201",
      kind: "clean",
      headSha: FULL_SHA_A,
    },
  );
});

test("recognizes only the closed official inline-parent review wrapper", () => {
  const review = liveCodexReview({
    state: "COMMENTED",
    body: officialInlineParentReviewBody(),
  });

  assert.equal(codexInlineParentReviewBodyHasClosedGrammar(review), true);
  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar({
      ...review,
      body: officialInlineParentReviewBody(undefined, pr215OfficialCodexDisclosure()),
    }),
    true,
    "the inline-parent wrapper accepts the already-closed PR 215 disclosure variant",
  );

  const pr215Disclosure = pr215OfficialCodexDisclosure();
  const malformedWrappers = [
    [
      "extra finding text inside disclosure",
      officialInlineParentReviewBody(undefined, pr215Disclosure.replace(
        "</details>",
        "Please fix the parser.\n</details>",
      )),
    ],
    [
      "URL inside disclosure",
      officialInlineParentReviewBody(undefined, pr215Disclosure.replace(
        "</details>",
        "See https://example.com/finding.\n</details>",
      )),
    ],
    [
      "extra finding text outside disclosure",
      `${officialInlineParentReviewBody(undefined, pr215Disclosure)}\nPlease fix the parser.`,
    ],
    [
      "URL outside disclosure",
      `${officialInlineParentReviewBody(undefined, pr215Disclosure)}\nhttps://example.com/finding`,
    ],
    [
      "nested disclosure",
      officialInlineParentReviewBody(undefined, pr215Disclosure.replace(
        "</details>",
        "<details>\n</details>\n</details>",
      )),
    ],
    [
      "unknown disclosure content",
      officialInlineParentReviewBody(undefined, pr215Disclosure.replace(
        "If Codex has suggestions, it will comment; otherwise it will react with 👍.",
        "Codex found a potential issue in this pull request.",
      )),
    ],
  ];
  for (const [name, body] of malformedWrappers) {
    assert.equal(
      codexInlineParentReviewBodyHasClosedGrammar({ ...review, body }),
      false,
      name,
    );
  }

  for (const [name, candidate] of [
    ["short reviewed commit mismatch", {
      ...review,
      body: officialInlineParentReviewBody(FULL_SHA_B.slice(0, 10)),
    }],
    ["full reviewed commit mismatch", {
      ...review,
      body: officialInlineParentReviewBody(FULL_SHA_B),
    }],
    ["wrong state", { ...review, state: "APPROVED" }],
  ]) {
    assert.equal(codexInlineParentReviewBodyHasClosedGrammar(candidate), false, name);
  }

  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar({
      ...review,
      body: "Unknown nonempty parent review body.",
    }),
    false,
  );
  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar({
      ...review,
      body: "### 💡 Codex Review",
    }),
    false,
  );
});

test("opts inline-parent review grammar into the exact v1 receipt envelope", () => {
  const unwrappedReview = liveCodexReview({
    state: "COMMENTED",
    body: officialInlineParentReviewBody(),
  });
  const bodyWithoutReviewedCommit = officialInlineParentReviewBody().replace(
    /^\*\*Reviewed commit:\*\* `[^`]+`\n/m,
    "",
  );
  const wrappedReview = {
    ...unwrappedReview,
    body: codexReviewReceiptEnvelope(unwrappedReview.body),
  };

  assert.equal(codexInlineParentReviewBodyHasClosedGrammar(unwrappedReview), true);
  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar(wrappedReview),
    false,
    "legacy default does not unwrap a receipt envelope",
  );
  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar(wrappedReview, {
      allowKnownReceiptEnvelope: false,
    }),
    false,
    "explicit legacy default does not unwrap a receipt envelope",
  );

  for (const commitRef of [
    FULL_SHA_A.slice(0, 7),
    FULL_SHA_A.slice(0, 10),
    FULL_SHA_A,
  ]) {
    const body = officialInlineParentReviewBody(commitRef);
    for (const candidateBody of [
      body,
      codexReviewReceiptEnvelope(body),
      codexReviewReceiptEnvelope(body).replace(/\n/g, "\r\n"),
    ]) {
      assert.equal(
        codexInlineParentReviewBodyHasClosedGrammar(
          { ...unwrappedReview, body: candidateBody },
          {
            allowShortCommitRefs: true,
            allowKnownReceiptEnvelope: true,
          },
        ),
        true,
        `accepted reviewed commit ${commitRef}`,
      );
    }
  }

  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar({
      ...unwrappedReview,
      body: bodyWithoutReviewedCommit,
    }),
    false,
    "the default legacy grammar still requires the body commit line",
  );
  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar(
      {
        ...unwrappedReview,
        body: bodyWithoutReviewedCommit,
      },
      { allowKnownReceiptEnvelope: true },
    ),
    false,
    "receipt opt-in alone does not authorize an unwrapped body without a commit line",
  );
  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar(
      {
        ...unwrappedReview,
        body: codexReviewReceiptEnvelope(bodyWithoutReviewedCommit),
      },
      { allowKnownReceiptEnvelope: true },
    ),
    true,
    "the opted-in native parent may bind through its full commit_id",
  );
  for (const body of [
    bodyWithoutReviewedCommit,
    `<!-- arbitrary leading -->\n${bodyWithoutReviewedCommit}\n<!-- arbitrary trailing -->`,
    `<!-- first --><!-- second -->${bodyWithoutReviewedCommit}<!-- third -->`,
  ]) {
    assert.equal(
      codexInlineParentReviewBodyHasClosedGrammar(
        { ...unwrappedReview, body },
        { allowBoundaryComments: true },
      ),
      true,
      "the V2 profile binds the visible wrapper directly to its full native commit_id",
    );
  }
  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar(
      {
        ...unwrappedReview,
        commit_id: FULL_SHA_A.slice(0, 10),
        body: codexReviewReceiptEnvelope(bodyWithoutReviewedCommit),
      },
      { allowKnownReceiptEnvelope: true },
    ),
    false,
    "omitting the body commit line requires a full native commit_id",
  );
  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar(
      {
        ...unwrappedReview,
        commit_id: FULL_SHA_A.slice(0, 10),
        body: bodyWithoutReviewedCommit,
      },
      { allowBoundaryComments: true },
    ),
    false,
    "boundary-comment mode still requires a full native commit_id for omitted body binding",
  );

  for (const [name, separator] of [
    ["one blank separator", "\n\n"],
    ["two blank separators", "\n\n\n"],
    ["three blank separators", "\n\n\n\n"],
    ["whitespace-only separator", "\n \t\n"],
    ["CRLF separators", "\r\n\r\n\r\n"],
  ]) {
    assert.equal(
      codexInlineParentReviewBodyHasClosedGrammar(
        {
          ...unwrappedReview,
          body: `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}${separator}${bodyWithoutReviewedCommit}`,
        },
        { allowKnownReceiptEnvelope: true },
      ),
      true,
      name,
    );
  }

  for (const commitRef of [FULL_SHA_B.slice(0, 10), FULL_SHA_B]) {
    assert.equal(
      codexInlineParentReviewBodyHasClosedGrammar(
        {
          ...unwrappedReview,
          body: codexReviewReceiptEnvelope(
            officialInlineParentReviewBody(commitRef),
          ),
        },
        {
          allowShortCommitRefs: true,
          allowKnownReceiptEnvelope: true,
        },
      ),
      false,
      `rejected mismatched reviewed commit ${commitRef}`,
    );
  }

  const malformedBodies = [
    ["unknown version", `<!-- codex-review-receipt:v2 -->\n\n${unwrappedReview.body}`],
    ["malformed marker", `<!-- codex-review-receipt:v1-->\n\n${unwrappedReview.body}`],
    ["missing blank-line boundary", `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n${unwrappedReview.body}`],
    [
      "malformed body commit line",
      codexReviewReceiptEnvelope(
        bodyWithoutReviewedCommit.replace(
          "Here are some automated review suggestions for this pull request.",
          "Here are some automated review suggestions for this pull request.\n\n**Reviewed commit:** `abc`",
        ),
      ),
    ],
    [
      "duplicate envelope",
      `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${unwrappedReview.body}`,
    ],
    ["marker only", CODEX_REVIEW_RECEIPT_ENVELOPE_V1],
    [
      "misplaced envelope",
      unwrappedReview.body.replace(
        "**Reviewed commit:**",
        `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n**Reviewed commit:**`,
      ),
    ],
    ["unknown HTML wrapper", `<!-- unrelated-wrapper -->\n\n${unwrappedReview.body}`],
  ];
  for (const [name, body] of malformedBodies) {
    assert.equal(
      codexInlineParentReviewBodyHasClosedGrammar(
        { ...unwrappedReview, body },
        {
          allowShortCommitRefs: true,
          allowKnownReceiptEnvelope: true,
        },
      ),
      false,
      name,
    );
  }
});

test("parses Codex Security Review templates separately from Code Review", () => {
  const securityDisclosure = [
    "<details> <summary>ℹ️ About Codex security reviews in GitHub</summary>",
    "<br/>",
    "",
    "This is an experimental Codex feature. Security reviews are triggered when:",
    '- You comment "@codex security review"',
    '- A regular code review gets triggered (for example, "@codex review" or when a PR is opened), and you’re opted in so security review runs alongside code review',
    "",
    "Once complete, Codex will leave suggestions, or a comment if no findings are found.",
    "",
    "",
    "</details>",
  ].join("\n");
  const cleanSecurityBody = [
    CODEX_REVIEW_RECEIPT_ENVELOPE_V1,
    "",
    "### 🛡️ Codex Security Review · _Automatically triggered_",
    "",
    "Security review completed. No security issues were found in this pull request.",
    "",
    `**Reviewed commit:** \`${FULL_SHA_A.slice(0, 10)}\``,
    "",
    "[View security finding report](https://chatgpt.com/codex/cloud/tasks/task_b_6b193c221118832aa5096e72acb98e04)",
    "",
    "_Only the user who started this review can view the report in Codex._",
    "",
    securityDisclosure,
  ].join("\n");
  const inlineParentSecurityBody = [
    CODEX_REVIEW_RECEIPT_ENVELOPE_V1,
    "",
    "",
    "### 🛡️ Codex Security Review · _Automatically triggered_",
    "",
    "Here are some automated security review suggestions for this pull request.",
    "",
    `**Reviewed commit:** \`${FULL_SHA_A.slice(0, 10)}\``,
    "    ",
    "",
    securityDisclosure,
  ].join("\n");
  const parserOptions = {
    allowShortCommitRefs: true,
    allowKnownReceiptEnvelope: true,
    allowBoundaryComments: true,
  };

  assert.equal(isCodexSecurityReviewBody(cleanSecurityBody, parserOptions), true);
  assert.equal(isCodexSecurityReviewBody(inlineParentSecurityBody, parserOptions), true);
  assert.equal(isCodexSecurityReviewBody(officialInlineParentReviewBody(), parserOptions), false);

  const cleanComment = {
    id: 901,
    body: cleanSecurityBody,
    created_at: "2026-12-09T11:35:06Z",
    updated_at: "2026-12-09T11:35:06Z",
    html_url: "https://github.com/owner/repo/pull/1#issuecomment-901",
    user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
    performed_via_github_app: { slug: "chatgpt-codex-connector" },
  };
  const parsedClean = parseCodexSecurityIssueCommentArtifact(cleanComment, parserOptions);
  assert.equal(parsedClean.lane, "security");
  assert.equal(parsedClean.kind, "clean");
  assert.equal(parsedClean.commitRef, FULL_SHA_A.slice(0, 10));

  const manualClean = parseCodexSecurityIssueCommentArtifact(
    {
      ...cleanComment,
      body: cleanSecurityBody.replace(
        "### 🛡️ Codex Security Review · _Automatically triggered_",
        "### 🛡️ Codex Security Review",
      ),
    },
    parserOptions,
  );
  assert.equal(manualClean.kind, "clean");

  for (const [name, mutated] of [
    ["missing receipt envelope", {
      ...cleanComment,
      body: cleanSecurityBody.replace(`${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n`, ""),
    }],
    ["edited comment", { ...cleanComment, updated_at: "2026-12-09T11:40:00Z" }],
    ["non-clean security text", {
      ...cleanComment,
      body: cleanSecurityBody.replace(
        "No security issues were found in this pull request.",
        "One security issue requires attention.",
      ),
    }],
    ["extra trailing text", { ...cleanComment, body: `${cleanSecurityBody}\nExtra finding.` }],
  ]) {
    const parsed = parseCodexSecurityIssueCommentArtifact(mutated, parserOptions);
    assert.equal(parsed.lane, "security", name);
    assert.equal(parsed.kind, "malformed", name);
  }
  assert.equal(
    parseCodexSecurityIssueCommentArtifact(
      { ...cleanComment, body: officialInlineParentReviewBody() },
      parserOptions,
    ),
    null,
  );

  const securityReview = liveCodexReview({
    state: "COMMENTED",
    commit_id: FULL_SHA_A,
    body: inlineParentSecurityBody,
  });
  const parsedReview = parseCodexSecurityReviewArtifact(securityReview, parserOptions);
  assert.equal(parsedReview.lane, "security");
  assert.equal(parsedReview.kind, "inline-parent");
  assert.equal(parsedReview.headSha, FULL_SHA_A);

  const withoutCommitLine = parseCodexSecurityReviewArtifact(
    {
      ...securityReview,
      body: inlineParentSecurityBody.replace(
        `**Reviewed commit:** \`${FULL_SHA_A.slice(0, 10)}\`\n`,
        "",
      ),
    },
    parserOptions,
  );
  assert.equal(withoutCommitLine.kind, "inline-parent");

  for (const [name, mutated] of [
    ["commit mismatch", {
      ...securityReview,
      body: inlineParentSecurityBody.replace(FULL_SHA_A.slice(0, 10), FULL_SHA_B.slice(0, 10)),
    }],
    ["wrong review state", { ...securityReview, state: "APPROVED" }],
    ["extra visible payload", { ...securityReview, body: `${inlineParentSecurityBody}\nExtra line.` }],
  ]) {
    const parsed = parseCodexSecurityReviewArtifact(mutated, parserOptions);
    assert.equal(parsed.lane, "security", name);
    assert.equal(parsed.kind, "malformed", name);
  }
  assert.equal(
    parseCodexSecurityReviewArtifact(
      liveCodexReview({ state: "COMMENTED", body: officialInlineParentReviewBody() }),
      parserOptions,
    ),
    null,
  );
});

test("opts native Codex review artifacts into the exact v1 receipt envelope", () => {
  const cleanBody = `Coverage: \`${FULL_SHA_A.slice(0, 10)}\`.\n\nNo findings.`;
  const cleanReview = liveCodexReview({ body: cleanBody });
  const wrappedCleanReview = {
    ...cleanReview,
    body: codexReviewReceiptEnvelope(cleanBody),
  };
  const cleanArtifact = parseCodexReviewArtifact(cleanReview, {
    owner: "owner",
    repo: "repo",
    allowShortCommitRefs: true,
  });
  assert.equal(cleanArtifact.kind, "clean");
  assert.equal(
    parseCodexReviewArtifact(wrappedCleanReview, {
      owner: "owner",
      repo: "repo",
      allowShortCommitRefs: true,
    }).kind,
    "malformed",
    "legacy default does not unwrap a receipt envelope",
  );
  assert.equal(
    parseCodexReviewArtifact(wrappedCleanReview, {
      owner: "owner",
      repo: "repo",
      allowShortCommitRefs: true,
      allowKnownReceiptEnvelope: false,
    }).kind,
    "malformed",
    "explicit legacy default does not unwrap a receipt envelope",
  );

  for (const body of [
    cleanBody,
    `Coverage: \`${FULL_SHA_A}\`.\n\nNo findings.`,
  ]) {
    const wrappedReview = {
      ...cleanReview,
      body: codexReviewReceiptEnvelope(body),
    };
    const unwrappedArtifact = parseCodexReviewArtifact(
      { ...cleanReview, body },
      { owner: "owner", repo: "repo", allowShortCommitRefs: true },
    );
    const wrappedArtifact = parseCodexReviewArtifact(wrappedReview, {
      owner: "owner",
      repo: "repo",
      allowShortCommitRefs: true,
      allowKnownReceiptEnvelope: true,
    });
    assert.deepEqual(wrappedArtifact, unwrappedArtifact);
    assert.equal(wrappedReview.body, codexReviewReceiptEnvelope(body));
  }

  const crlfReview = {
    ...cleanReview,
    body: codexReviewReceiptEnvelope(cleanBody).replace(/\n/g, "\r\n"),
  };
  assert.equal(
    parseCodexReviewArtifact(crlfReview, {
      owner: "owner",
      repo: "repo",
      allowShortCommitRefs: true,
      allowKnownReceiptEnvelope: true,
    }).kind,
    "clean",
    "CRLF receipt envelope is normalized before strict unwrapping",
  );

  const findingBody = [
    "### 💡 Codex Review",
    "",
    `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/lib.mjs#L7`,
  ].join("\n");
  const findingReview = liveCodexReview({
    state: "COMMENTED",
    body: codexReviewReceiptEnvelope(findingBody),
  });
  const findingArtifact = parseCodexReviewArtifact(findingReview, {
    owner: "owner",
    repo: "repo",
    allowShortCommitRefs: true,
    allowKnownReceiptEnvelope: true,
  });
  assert.equal(findingArtifact.kind, "finding");
  assert.equal(findingArtifact.headSha, FULL_SHA_A);
  assert.equal(findingArtifact.findingCount, 1);
  assert.deepEqual(findingArtifact.samples, ["src/lib.mjs:7"]);
  assert.equal(findingReview.body, codexReviewReceiptEnvelope(findingBody));

  const mismatchedFinding = parseCodexReviewArtifact(
    {
      ...findingReview,
      body: codexReviewReceiptEnvelope(findingBody.replace(FULL_SHA_A, FULL_SHA_B)),
    },
    {
      owner: "owner",
      repo: "repo",
      allowShortCommitRefs: true,
      allowKnownReceiptEnvelope: true,
    },
  );
  assert.equal(mismatchedFinding.kind, "malformed");
  assert.equal(
    mismatchedFinding.reason,
    "Codex review finding links conflict with the parent review commit",
  );

  for (const [name, body] of [
    ["unknown version", `<!-- codex-review-receipt:v2 -->\n\n${cleanBody}`],
    ["malformed marker", `<!-- codex-review-receipt:v1-->\n\n${cleanBody}`],
    ["missing blank-line boundary", `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n${cleanBody}`],
    [
      "duplicate envelope",
      `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${cleanBody}`,
    ],
    ["marker only", CODEX_REVIEW_RECEIPT_ENVELOPE_V1],
    [
      "misplaced envelope",
      cleanBody.replace(
        "No findings.",
        `No findings.\n\n${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}`,
      ),
    ],
  ]) {
    const artifact = parseCodexReviewArtifact(
      { ...cleanReview, body },
      {
        owner: "owner",
        repo: "repo",
        allowShortCommitRefs: true,
        allowKnownReceiptEnvelope: true,
      },
    );
    assert.equal(artifact.kind, "malformed", name);
  }

  const wrongType = parseCodexReviewArtifact(
    {
      ...wrappedCleanReview,
      user: { login: "chatgpt-codex-connector[bot]", type: "User" },
    },
    {
      owner: "owner",
      repo: "repo",
      allowShortCommitRefs: true,
      allowKnownReceiptEnvelope: true,
    },
  );
  assert.equal(wrongType.kind, "malformed");
  assert.equal(wrongType.reason, "configured Codex review author is not a Bot");

  const shortParentCommit = parseCodexReviewArtifact(
    {
      ...wrappedCleanReview,
      commit_id: FULL_SHA_A.slice(0, 10),
    },
    {
      owner: "owner",
      repo: "repo",
      allowShortCommitRefs: true,
      allowKnownReceiptEnvelope: true,
    },
  );
  assert.equal(shortParentCommit.kind, "malformed");
  assert.equal(shortParentCommit.reason, "Codex review is not bound to a full commit SHA");
});

test("accepts only closed APPROVED bodies whose 10/40-hex refs agree with commit_id", () => {
  for (const body of [
    undefined,
    "",
    "Looks good.",
    "Coverage: `parseCodexIssueCommentArtifact`, `test/core.test.mjs`.\n\nNo findings.",
    "Review coverage: `error-paths` and `focused-tests`.\n\nNo findings.",
    "Coverage: `docs/high-level-design.md`, `test/findings.test.mjs`, and `src/low-level-api.mjs`.\n\nNo findings.",
    "Coverage: `critical_path`, `findingParser`, and `authenticator`.\n\nNo findings.",
    `Coverage: \`${FULL_SHA_A.slice(0, 10)}\`.\n\nNo findings.`,
    `Coverage: \`${FULL_SHA_A}\`.\n\nNo findings.`,
    `Coverage: \`${FULL_SHA_A.slice(0, 10)}\` and \`${FULL_SHA_A}\`.\n\nNo findings.`,
  ]) {
    const artifact = parseCodexReviewArtifact(
      liveCodexReview({ body }),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "clean", body);
  }
});

test("rejects any 10/40-hex APPROVED body ref that conflicts with native commit_id", () => {
  for (const body of [
    `Coverage: \`${FULL_SHA_B.slice(0, 10)}\`.\n\nNo findings.`,
    `Coverage: \`${FULL_SHA_B}\`.\n\nNo findings.`,
    `Coverage: \`${FULL_SHA_A.slice(0, 10)}\` and \`${FULL_SHA_B}\`.\n\nNo findings.`,
  ]) {
    const artifact = parseCodexReviewArtifact(
      liveCodexReview({ body }),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", body);
    assert.equal(
      artifact.reason,
      "Codex approved review body commit reference conflicts with native review commit",
      body,
    );
  }
});

test("rejects contradictory content anywhere in APPROVED review bodies", () => {
  const cases = [
    `Reviewed the parser.\n### 💡 Codex Review\nNo findings.`,
    `Coverage: https://github.com/owner/repo/blob/${FULL_SHA_A}/src/core.mjs.\nNo findings.`,
    "Reviewed a race that drops writes.\nNo findings.",
    ...[
      "P0",
      "P1",
      "P2",
      "P3",
      "S0",
      "S1",
      "S2",
      "S3",
      "critical",
      "high",
      "medium",
      "low",
      "finding",
      "findings",
      "blocker",
      "blocking",
      "found",
      "detected",
      "data-loss",
      "auth-bypass",
    ].map((target) => `Coverage: \`${target}\`.\n\nNo findings.`),
    "![P2 Badge](https://img.shields.io/badge/P2-finding-yellow)\nNo findings.",
    "No findings.\nReviewed the parser.",
    "No findings.\nNo findings.",
  ];

  for (const body of cases) {
    const artifact = parseCodexReviewArtifact(
      liveCodexReview({ body }),
      { owner: "owner", repo: "repo" },
    );
    assert.equal(artifact.kind, "malformed", body);
  }
});

test("rejects clean Codex reviews with a wrong user type or short parent commit", () => {
  const wrongType = parseCodexReviewArtifact(
    liveCodexReview({
      user: { login: "chatgpt-codex-connector[bot]", type: "User" },
    }),
    { owner: "owner", repo: "repo" },
  );
  const shortCommit = parseCodexReviewArtifact(
    liveCodexReview({
      commit_id: "abcdef1234",
      body: "Coverage: `abcdef1234`.\n\nNo findings.",
    }),
    { owner: "owner", repo: "repo" },
  );

  assert.equal(wrongType.kind, "malformed");
  assert.equal(wrongType.reason, "configured Codex review author is not a Bot");
  assert.equal(shortCommit.kind, "malformed");
  assert.equal(shortCommit.reason, "Codex review is not bound to a full commit SHA");
});

test("treats a finding-formatted APPROVED review as a finding", () => {
  const artifact = parseCodexReviewArtifact(
    liveCodexReview({
      state: "APPROVED",
      body: [
        "### 💡 Codex Review",
        "",
        `https://github.com/owner/repo/blob/${FULL_SHA_A}/src/lib.mjs#L7`,
      ].join("\n"),
    }),
    { owner: "owner", repo: "repo" },
  );

  assert.equal(artifact.kind, "finding");
  assert.equal(artifact.headSha, FULL_SHA_A);
  assert.equal(artifact.findingCount, 1);
  assert.deepEqual(artifact.samples, ["src/lib.mjs:7"]);
});

test("rejects a Codex review finding whose URL conflicts with the parent commit", () => {
  const artifact = parseCodexReviewArtifact(
    liveCodexReview({
      state: "COMMENTED",
      body: [
        "### 💡 Codex Review",
        "",
        `https://github.com/owner/repo/blob/${FULL_SHA_B}/src/lib.mjs#L7`,
      ].join("\n"),
    }),
    { owner: "owner", repo: "repo" },
  );

  assert.equal(artifact.kind, "malformed");
  assert.equal(
    artifact.reason,
    "Codex review finding links conflict with the parent review commit",
  );
});

test("sorts same-channel Codex artifacts by provider ID when timestamps tie", () => {
  const sorted = sortCodexArtifactsNewestFirst([
    {
      source: "issue-comment",
      id: "9",
      createdAt: "2026-07-23T08:00:00Z",
    },
    {
      source: "pull-request-review",
      id: "1",
      createdAt: "2026-07-23T08:01:00Z",
    },
    {
      source: "issue-comment",
      id: "10",
      createdAt: "2026-07-23T08:00:00Z",
    },
  ]);

  assert.deepEqual(sorted.map((artifact) => artifact.id), ["1", "10", "9"]);
});

test("annotates current and historical unresolved Codex threads from exact parent commits", () => {
  const result = collectCodexThreadEvidence(
    [
      {
        id: 301,
        node_id: reviewCommentNodeId(301),
        path: "src/current.mjs",
        original_line: 7,
        original_commit_id: FULL_SHA_A,
        pull_request_review_id: 401,
        user: {
          login: "chatgpt-codex-connector[bot]",
          type: "Bot",
        },
      },
      {
        id: 302,
        node_id: reviewCommentNodeId(302),
        path: "src/history.mjs",
        original_line: 8,
        original_commit_id: FULL_SHA_B,
        pull_request_review_id: 402,
        user: {
          login: "chatgpt-codex-connector[bot]",
          type: "Bot",
        },
      },
    ],
    [
      liveCodexReview({
        id: 401,
        state: "COMMENTED",
        commit_id: FULL_SHA_A,
      }),
      liveCodexReview({
        id: 402,
        state: "COMMENTED",
        commit_id: FULL_SHA_B,
      }),
    ],
    [
      {
        id: "current-thread",
        isResolved: false,
        isOutdated: false,
        path: "src/current.mjs",
        line: 7,
        comments: { nodes: [graphqlReviewComment(301)] },
      },
      {
        id: "historical-thread",
        isResolved: false,
        isOutdated: true,
        path: "src/history.mjs",
        line: 7,
        comments: { nodes: [graphqlReviewComment(302)] },
      },
    ],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 2,
    ids: ["thread:current-thread", "thread:historical-thread"],
    samples: ["src/current.mjs:7", "src/history.mjs:7"],
    errors: [],
    transientErrors: [],
    validatedCodexInlineParentReviewIds: ["401", "402"],
    findings: [
      {
        id: "thread:current-thread",
        sample: "src/current.mjs:7",
        headSha: FULL_SHA_A,
        currentHead: true,
      },
      {
        id: "thread:historical-thread",
        sample: "src/history.mjs:7",
        headSha: FULL_SHA_B,
        currentHead: false,
      },
    ],
  });
});

test("requires a full current-head SHA before annotating Codex thread evidence", () => {
  for (const headSha of [undefined, "", "abcdef1234", `${FULL_SHA_A}0`]) {
    const result = collectCodexThreadEvidence([], [], [], undefined, headSha);
    assert.deepEqual(
      result,
      {
        count: 0,
        ids: [],
        samples: [],
        errors: ["current head is not a full commit SHA"],
        transientErrors: [],
        validatedCodexInlineParentReviewIds: [],
        findings: [],
      },
      String(headSha),
    );
  }
});

test("matches unresolved Codex threads with review-comment IDs above signed 32-bit range", () => {
  const result = collectUnresolvedCodexThreadFindings(
    [
      {
        id: LARGE_REVIEW_COMMENT_ID,
        node_id: LARGE_REVIEW_COMMENT_NODE_ID,
        path: "src/large-id.mjs",
        line: 8,
        original_commit_id: FULL_SHA_A,
        pull_request_review_id: 402,
        user: {
          login: "chatgpt-codex-connector[bot]",
          type: "Bot",
        },
      },
    ],
    [
      liveCodexReview({
        id: 402,
        state: "COMMENTED",
      }),
    ],
    [
      {
        id: "large-id-thread",
        isResolved: false,
        comments: {
          nodes: [{
            id: LARGE_REVIEW_COMMENT_NODE_ID,
            fullDatabaseId: String(LARGE_REVIEW_COMMENT_ID),
          }],
        },
      },
    ],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 1,
    ids: ["thread:large-id-thread"],
    samples: ["src/large-id.mjs:8"],
    errors: [],
    transientErrors: [],
  });
});

test("rejects duplicate REST parent review IDs instead of applying last-wins mapping", () => {
  const result = collectUnresolvedCodexThreadFindings(
    [{
      id: 930,
      node_id: reviewCommentNodeId(930),
      path: "src/duplicate-parent.mjs",
      line: 8,
      original_commit_id: FULL_SHA_A,
      pull_request_review_id: 430,
      user: {
        login: "chatgpt-codex-connector[bot]",
        type: "Bot",
      },
    }],
    [
      liveCodexReview({
        id: 430,
        state: "COMMENTED",
        commit_id: FULL_SHA_A,
      }),
      liveCodexReview({
        id: 430,
        state: "COMMENTED",
        commit_id: FULL_SHA_B,
      }),
    ],
    [{
      id: "duplicate-parent-thread",
      isResolved: false,
      comments: { nodes: [graphqlReviewComment(930)] },
    }],
    undefined,
    FULL_SHA_A,
  );

  assert.equal(result.count, 1);
  assert.deepEqual(result.errors, [
    "REST review snapshot contains duplicate numeric id 430",
  ]);
});

test("requires canonical string GraphQL fullDatabaseId values even for resolved threads", () => {
  for (const fullDatabaseId of [930, "0930", "-1", "1.5"]) {
    const result = collectUnresolvedCodexThreadFindings(
      [{
        id: 930,
        node_id: reviewCommentNodeId(930),
        user: { login: "octocat", type: "User" },
      }],
      [],
      [{
        id: "resolved-id-schema-thread",
        isResolved: true,
        comments: {
          nodes: [{
            id: reviewCommentNodeId(930),
            fullDatabaseId,
          }],
        },
      }],
      undefined,
      FULL_SHA_A,
    );

    assert.equal(result.count, 0, String(fullDatabaseId));
    assert.deepEqual(result.errors, [
      `resolved review thread resolved-id-schema-thread contains GraphQL comment ` +
        `${reviewCommentNodeId(930)} without a valid fullDatabaseId`,
    ]);
  }
});

test("resolved historical threads still require complete trusted identities", () => {
  const result = collectUnresolvedCodexThreadFindings(
    [
      {
        id: 302,
        node_id: reviewCommentNodeId(302),
        path: "src/resolved.mjs",
        original_line: 8,
        original_commit_id: "old",
        pull_request_review_id: 999,
        user: { login: "chatgpt-codex-connector[bot]" },
      },
    ],
    [],
    [
      {
        id: "resolved-historical-thread",
        isResolved: true,
        isOutdated: true,
        comments: { nodes: [graphqlReviewComment(302)] },
      },
    ],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: ["review comment 302 author is not a Bot"],
    transientErrors: [],
  });
});

test("counts unresolved inline findings only after exact Bot and commit binding", () => {
  const exactBot = {
    login: "chatgpt-codex-connector[bot]",
    type: "Bot",
  };
  const cases = [
    {
      name: "exact binding",
      comment: {},
      review: {},
      expectedCount: 1,
      expectedError: null,
    },
    {
      name: "comment author is not an exact Bot",
      comment: {
        user: { login: "chatgpt-codex-connector[bot]", type: "User" },
      },
      review: {},
      expectedCount: 0,
      expectedError: "review comment 303 author is not a Bot",
    },
    {
      name: "parent author is not an exact Bot",
      comment: {},
      review: {
        user: { login: "chatgpt-codex-connector[bot]", type: "User" },
      },
      expectedCount: 0,
      expectedError: "review comment 303 parent review author is not a configured Bot",
    },
    {
      name: "short original commit",
      comment: { original_commit_id: "abcdef1234" },
      review: {},
      expectedCount: 0,
      expectedError: "review comment 303 is not bound through full commit SHAs",
    },
    {
      name: "short parent commit",
      comment: {},
      review: { commit_id: "abcdef1234" },
      expectedCount: 0,
      expectedError: "review comment 303 is not bound through full commit SHAs",
    },
    {
      name: "conflicting full commits",
      comment: { original_commit_id: FULL_SHA_B },
      review: {},
      expectedCount: 0,
      expectedError: "review comment 303 original commit conflicts with its parent review",
    },
  ];

  for (const { name, comment, review, expectedCount, expectedError } of cases) {
    const result = collectUnresolvedCodexThreadFindings(
      [{
        id: 303,
        node_id: reviewCommentNodeId(303),
        path: "src/binding.mjs",
        line: 9,
        original_commit_id: FULL_SHA_A,
        pull_request_review_id: 403,
        user: exactBot,
        ...comment,
      }],
      [liveCodexReview({ id: 403, state: "COMMENTED", ...review })],
      [{
        id: "exact-binding",
        isResolved: false,
        comments: { nodes: [graphqlReviewComment(303)] },
      }],
      undefined,
      FULL_SHA_A,
    );

    assert.equal(result.count, expectedCount, name);
    assert.deepEqual(
      result.ids,
      expectedCount === 1 ? ["thread:exact-binding"] : [],
      name,
    );
    assert.deepEqual(
      result.samples,
      expectedCount === 1 ? ["src/binding.mjs:9"] : [],
      name,
    );
    assert.deepEqual(result.errors, expectedError ? [expectedError] : [], name);
    assert.deepEqual(result.transientErrors, [], name);
  }
});

test("uses exact GraphQL resolution as the sole closure for bound Codex threads", () => {
  const cases = [
    {
      name: "active unresolved",
      isResolved: false,
      isOutdated: false,
      expectedCount: 1,
    },
    {
      name: "outdated unresolved",
      isResolved: false,
      isOutdated: true,
      expectedCount: 1,
    },
    {
      name: "exactly resolved",
      isResolved: true,
      isOutdated: true,
      expectedCount: 0,
    },
  ];

  for (const { name, isResolved, isOutdated, expectedCount } of cases) {
    const evidence = collectCodexThreadEvidence(
      [{
        id: 310,
        node_id: reviewCommentNodeId(310),
        path: "src/closure.mjs",
        line: 14,
        original_commit_id: FULL_SHA_A,
        pull_request_review_id: 410,
        user: {
          login: "chatgpt-codex-connector[bot]",
          type: "Bot",
        },
      }],
      [liveCodexReview({ id: 410, state: "COMMENTED" })],
      [{
        id: "closure-thread",
        isResolved,
        isOutdated,
        comments: { nodes: [graphqlReviewComment(310)] },
      }],
      undefined,
      FULL_SHA_A,
    );

    assert.equal(evidence.count, expectedCount, name);
    assert.deepEqual(evidence.errors, [], name);
    assert.deepEqual(evidence.transientErrors, [], name);
    assert.deepEqual(evidence.validatedCodexInlineParentReviewIds, ["410"], name);
    assert.deepEqual(
      evidence.findings,
      expectedCount === 1
        ? [{
            id: "thread:closure-thread",
            sample: "src/closure.mjs:14",
            headSha: FULL_SHA_A,
            currentHead: true,
          }]
        : [],
      name,
    );
  }
});

test("does not close an unresolved historical thread with an unrelated later clean review", () => {
  const evidence = collectCodexThreadEvidence(
    [{
      id: 311,
      node_id: reviewCommentNodeId(311),
      path: "src/historical-open.mjs",
      line: 15,
      original_commit_id: FULL_SHA_B,
      pull_request_review_id: 411,
      user: {
        login: "chatgpt-codex-connector[bot]",
        type: "Bot",
      },
    }],
    [
      liveCodexReview({
        id: 411,
        state: "COMMENTED",
        commit_id: FULL_SHA_B,
        submitted_at: "2026-07-23T08:00:00Z",
      }),
      liveCodexReview({
        id: 412,
        state: "APPROVED",
        commit_id: FULL_SHA_A,
        body: "Looks good.",
        submitted_at: "2026-07-23T08:05:00Z",
      }),
    ],
    [{
      id: "historical-open-thread",
      isResolved: false,
      isOutdated: true,
      comments: { nodes: [graphqlReviewComment(311)] },
    }],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(evidence.findings, [{
    id: "thread:historical-open-thread",
    sample: "src/historical-open.mjs:15",
    headSha: FULL_SHA_B,
    currentHead: false,
  }]);
  assert.equal(evidence.count, 1);
  assert.deepEqual(evidence.errors, []);
  assert.deepEqual(evidence.transientErrors, []);
});

test("reports missing current threads, missing parents, and conflicting inline commits", () => {
  const codexUser = {
    login: "chatgpt-codex-connector[bot]",
    type: "Bot",
  };
  const result = collectUnresolvedCodexThreadFindings(
    [
      {
        id: 305,
        node_id: reviewCommentNodeId(305),
        original_commit_id: FULL_SHA_A,
        pull_request_review_id: 405,
        user: codexUser,
      },
      {
        id: 306,
        node_id: reviewCommentNodeId(306),
        path: "src/missing-parent.mjs",
        line: 11,
        original_commit_id: FULL_SHA_B,
        pull_request_review_id: 999,
        user: codexUser,
      },
      {
        id: 307,
        node_id: reviewCommentNodeId(307),
        path: "src/conflict.mjs",
        line: 12,
        original_commit_id: FULL_SHA_A,
        pull_request_review_id: 407,
        user: codexUser,
      },
      {
        id: 308,
        node_id: reviewCommentNodeId(308),
        original_commit_id: FULL_SHA_B,
        pull_request_review_id: 408,
        user: codexUser,
      },
      {
        id: 309,
        node_id: reviewCommentNodeId(309),
        path: "src/invalid-parent.mjs",
        line: 13,
        original_commit_id: FULL_SHA_A,
        pull_request_review_id: null,
        user: codexUser,
      },
    ],
    [
      liveCodexReview({
        id: 407,
        commit_id: FULL_SHA_B,
      }),
    ],
    [
      {
        id: "missing-parent",
        isResolved: false,
        comments: { nodes: [graphqlReviewComment(306)] },
      },
      {
        id: "commit-conflict",
        isResolved: false,
        comments: { nodes: [graphqlReviewComment(307)] },
      },
      {
        id: "invalid-parent",
        isResolved: false,
        comments: { nodes: [graphqlReviewComment(309)] },
      },
    ],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: [
      "review comment 307 original commit conflicts with its parent review",
      "review comment 309 has no valid parent review id",
    ],
    transientErrors: [
      "review comment 305 has no loaded review thread",
      "review comment 306 has no loaded parent review",
      "review comment 308 has no loaded review thread",
    ],
  });
});

test("rejects unresolved GraphQL comments missing from the complete REST snapshot", () => {
  const result = collectUnresolvedCodexThreadFindings(
    [],
    [],
    [{
      id: "orphan-thread",
      isResolved: false,
      comments: { nodes: [graphqlReviewComment(901)] },
    }],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: [],
    transientErrors: [
      `unresolved review thread orphan-thread contains GraphQL comment ` +
        `${reviewCommentNodeId(901)} ` +
        "missing from the complete REST review-comment snapshot",
    ],
  });
});

test("requires GraphQL review-thread isResolved to be exactly boolean", () => {
  const invalidValues = [undefined, null, 0, 1, "false", {}];
  const reviewThreads = invalidValues.map((isResolved, index) => ({
    id: `invalid-resolution-${index}`,
    ...(isResolved === undefined ? {} : { isResolved }),
    comments: { nodes: [] },
  }));

  const result = collectUnresolvedCodexThreadFindings(
    [],
    [],
    reviewThreads,
    undefined,
    FULL_SHA_A,
  );

  assert.equal(result.count, 0);
  assert.deepEqual(result.transientErrors, []);
  assert.deepEqual(
    result.errors,
    invalidValues.map(
      (_, index) =>
        `GraphQL review thread invalid-resolution-${index} ` +
        "has a non-boolean isResolved value",
    ),
  );
});

test("rejects conflicting opaque identities for the same REST and GraphQL full ID", () => {
  const restNodeId = reviewCommentNodeId(904);
  const graphqlNodeId = `${restNodeId}Conflict`;
  const result = collectUnresolvedCodexThreadFindings(
    [{
      id: 904,
      node_id: restNodeId,
      user: { login: "octocat", type: "User" },
    }],
    [],
    [{
      id: "opaque-conflict-thread",
      isResolved: false,
      comments: {
        nodes: [{
          id: graphqlNodeId,
          fullDatabaseId: "904",
        }],
      },
    }],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: [
      `unresolved review thread opaque-conflict-thread maps GraphQL fullDatabaseId ` +
        `904 to opaque id ${graphqlNodeId}, but REST maps it to conflicting ` +
        `node_id ${restNodeId}`,
    ],
    transientErrors: [],
  });
});

test("rejects missing, duplicate, and conflicting GraphQL review-thread identities", () => {
  const duplicateThreadId = "PRRT_kwDOReviewGateDuplicate";
  const conflictingThreadId = "PRRT_kwDOReviewGateConflict";
  const result = collectUnresolvedCodexThreadFindings(
    [],
    [],
    [
      {
        id: null,
        isResolved: true,
        comments: { nodes: [] },
      },
      {
        id: duplicateThreadId,
        isResolved: true,
        comments: { nodes: [] },
      },
      {
        id: duplicateThreadId,
        isResolved: true,
        comments: { nodes: [] },
      },
      {
        id: conflictingThreadId,
        isResolved: true,
        isOutdated: false,
        comments: { nodes: [] },
      },
      {
        id: conflictingThreadId,
        isResolved: false,
        isOutdated: true,
        comments: { nodes: [] },
      },
    ],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: [
      "GraphQL review-thread snapshot contains a thread without a valid opaque id",
      `GraphQL review-thread snapshot contains duplicate or conflicting thread id ` +
        duplicateThreadId,
      `GraphQL review-thread snapshot contains duplicate or conflicting thread id ` +
        conflictingThreadId,
    ],
    transientErrors: [],
  });
});

test("rejects REST review comments missing an opaque node identity", () => {
  const result = collectUnresolvedCodexThreadFindings(
    [{
      id: 901,
      user: { login: "octocat", type: "User" },
    }],
    [],
    [],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: ["REST review-comment 901 is missing a valid opaque node_id"],
    transientErrors: [],
  });
});

test("rejects unresolved GraphQL comments missing opaque or full database identities", () => {
  const human = { login: "octocat", type: "User" };
  const result = collectUnresolvedCodexThreadFindings(
    [
      {
        id: 902,
        node_id: reviewCommentNodeId(902),
        user: human,
      },
      {
        id: 903,
        node_id: reviewCommentNodeId(903),
        user: human,
      },
    ],
    [],
    [{
      id: "missing-identities",
      isResolved: false,
      comments: {
        nodes: [
          {
            id: null,
            fullDatabaseId: "902",
          },
          {
            id: reviewCommentNodeId(903),
            fullDatabaseId: null,
          },
        ],
      },
    }],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: [
      "unresolved review thread missing-identities contains a GraphQL comment " +
        "without a valid opaque id",
      `unresolved review thread missing-identities contains GraphQL comment ` +
        `${reviewCommentNodeId(903)} without a valid fullDatabaseId`,
    ],
    transientErrors: [],
  });
});

test("rejects duplicate REST numeric and opaque review-comment identities", () => {
  const human = { login: "octocat", type: "User" };
  const result = collectUnresolvedCodexThreadFindings(
    [
      {
        id: 910,
        node_id: reviewCommentNodeId(910),
        user: human,
      },
      {
        id: 910,
        node_id: reviewCommentNodeId(911),
        user: human,
      },
      {
        id: 912,
        node_id: reviewCommentNodeId(910),
        user: human,
      },
    ],
    [],
    [],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: [
      "REST review-comment snapshot contains duplicate numeric id 910",
      `REST review-comment snapshot contains duplicate node_id ${reviewCommentNodeId(910)}`,
    ],
    transientErrors: [],
  });
});

test("rejects duplicate and conflicting GraphQL opaque and full identities", () => {
  const human = { login: "octocat", type: "User" };
  const result = collectUnresolvedCodexThreadFindings(
    [
      {
        id: 920,
        node_id: reviewCommentNodeId(920),
        user: human,
      },
      {
        id: 921,
        node_id: reviewCommentNodeId(921),
        user: human,
      },
    ],
    [],
    [
      {
        id: "thread-a",
        isResolved: false,
        comments: {
          nodes: [
            graphqlReviewComment(920),
            {
              id: reviewCommentNodeId(920),
              fullDatabaseId: "921",
            },
            {
              id: reviewCommentNodeId(921),
              fullDatabaseId: "920",
            },
          ],
        },
      },
      {
        id: "thread-b",
        isResolved: true,
        comments: {
          nodes: [
            {
              id: reviewCommentNodeId(920),
              fullDatabaseId: "922",
            },
            {
              id: reviewCommentNodeId(922),
              fullDatabaseId: "920",
            },
          ],
        },
      },
    ],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: [
      `GraphQL review comment opaque id ${reviewCommentNodeId(920)} ` +
        "appears more than once in thread thread-a",
      "GraphQL review comment fullDatabaseId 920 appears more than once in thread thread-a",
      `unresolved review thread thread-a maps GraphQL comment ${reviewCommentNodeId(921)} ` +
        "fullDatabaseId 920 to conflicting REST numeric id 921",
      `GraphQL review comment opaque id ${reviewCommentNodeId(920)} ` +
        "appears in multiple review threads",
      "GraphQL review comment fullDatabaseId 920 appears in multiple review threads",
      `resolved review thread thread-b maps GraphQL fullDatabaseId 920 to opaque id ` +
        `${reviewCommentNodeId(922)}, but REST maps it to conflicting node_id ` +
        `${reviewCommentNodeId(920)}`,
    ],
    transientErrors: [],
  });
});

test("keeps fully mapped pure-human unresolved threads out of Codex findings", () => {
  const result = collectUnresolvedCodexThreadFindings(
    [{
      id: 903,
      node_id: reviewCommentNodeId(903),
      path: "src/human.mjs",
      line: 9,
      user: { login: "octocat", type: "User" },
    }],
    [],
    [{
      id: "human-thread",
      isResolved: false,
      comments: { nodes: [graphqlReviewComment(903)] },
    }],
    undefined,
    FULL_SHA_A,
  );

  assert.deepEqual(result, {
    count: 0,
    ids: [],
    samples: [],
    errors: [],
    transientErrors: [],
  });
});

test("collects only current-head Codex inline findings", () => {
  const comments = [
    {
      id: 10,
      path: "src/lib.rs",
      line: 7,
      commit_id: "head",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
    {
      id: 11,
      path: "src/old.rs",
      line: 8,
      commit_id: "old",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
    {
      id: 12,
      path: "src/human.rs",
      line: 9,
      commit_id: "head",
      user: { login: "octocat" },
    },
  ];

  assert.deepEqual(collectCurrentHeadCodexFindings(comments, [], "head"), {
    count: 1,
    ids: ["10"],
    samples: ["src/lib.rs:7"],
  });
});

test("ignores resolved but retains outdated unresolved current-head Codex inline threads", () => {
  const comments = [
    {
      id: 10,
      node_id: reviewCommentNodeId(10),
      path: "src/resolved.rs",
      line: null,
      original_line: 7,
      commit_id: "head",
      original_commit_id: "old",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
    {
      id: 11,
      node_id: reviewCommentNodeId(11),
      path: "src/outdated.rs",
      line: null,
      original_line: 8,
      commit_id: "head",
      original_commit_id: "old",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
    {
      id: 12,
      node_id: reviewCommentNodeId(12),
      path: "src/active.rs",
      line: 9,
      commit_id: "head",
      original_commit_id: "head",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
  ];
  const reviewThreads = [
    {
      id: "resolved-thread",
      isResolved: true,
      isOutdated: true,
      comments: { nodes: [graphqlReviewComment(10)] },
    },
    {
      id: "outdated-thread",
      isResolved: false,
      isOutdated: true,
      comments: { nodes: [graphqlReviewComment(11)] },
    },
    {
      id: "active-thread",
      isResolved: false,
      isOutdated: false,
      comments: { nodes: [graphqlReviewComment(12)] },
    },
  ];

  assert.deepEqual(collectCurrentHeadCodexFindings(comments, [], "head", undefined, reviewThreads), {
    count: 2,
    ids: ["11", "12"],
    samples: ["src/outdated.rs:8", "src/active.rs:9"],
  });
});

test("treats unmapped current-head Codex inline comments as findings", () => {
  const comments = [
    {
      id: 10,
      path: "src/lib.rs",
      line: 7,
      commit_id: "head",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
  ];

  assert.deepEqual(collectCurrentHeadCodexFindings(comments, [], "head", undefined, []), {
    count: 1,
    ids: ["10"],
    samples: ["src/lib.rs:7"],
  });
});

test("collects current-head Codex review-body findings", () => {
  const body = [
    "### 💡 Codex Review",
    "",
    "https://github.com/owner/repo/blob/head/src/daemon.rs#L285-L290",
    "**<sub><sub>![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub> Finding title**",
  ].join("\n");
  const reviews = [
    {
      id: 20,
      state: "COMMENTED",
      commit_id: "head",
      body,
      user: { login: "chatgpt-codex-connector[bot]" },
    },
    {
      id: 21,
      state: "COMMENTED",
      commit_id: "old",
      body: body.replace("/blob/head/", "/blob/old/"),
      user: { login: "chatgpt-codex-connector[bot]" },
    },
    {
      id: 22,
      state: "COMMENTED",
      commit_id: "head",
      body: "Codex Review: Didn't find any major issues. :+1:",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
  ];

  assert.equal(isCurrentHeadCodexReviewBodyFinding(reviews[0], "head"), true);
  assert.equal(isCurrentHeadCodexReviewBodyFinding(reviews[1], "head"), false);
  assert.equal(isCurrentHeadCodexReviewBodyFinding(reviews[2], "head"), false);
  assert.equal(codexReviewBodyFindingSample(body, "head"), "src/daemon.rs:285");
  assert.deepEqual(collectCurrentHeadCodexFindings([], reviews, "head"), {
    count: 1,
    ids: ["review:20"],
    samples: ["src/daemon.rs:285"],
  });
});

test("combines inline and review-body Codex findings", () => {
  const comments = [
    {
      id: 10,
      path: "src/lib.rs",
      line: 7,
      commit_id: "head",
      user: { login: "chatgpt-codex-connector[bot]" },
    },
  ];
  const reviews = [
    {
      id: 20,
      state: "COMMENTED",
      commit_id: "head",
      body: [
        "### 💡 Codex Review",
        "",
        "https://github.com/owner/repo/blob/head/src/daemon.rs#L285-L290",
      ].join("\n"),
      user: { login: "chatgpt-codex-connector[bot]" },
    },
  ];

  assert.deepEqual(collectCurrentHeadCodexFindings(comments, reviews, "head"), {
    count: 2,
    ids: ["10", "review:20"],
    samples: ["src/lib.rs:7", "src/daemon.rs:285"],
  });
});

test("treats eyes newer than an old +1 as ongoing bootstrap activity", () => {
  assert.equal(
    codexAutoReviewLooksOngoing({
      plusOne: {
        id: "1",
        content: "+1",
        createdAt: "2026-04-26T10:00:00Z",
        user: "chatgpt-codex-connector[bot]",
      },
      eyes: {
        id: "2",
        content: "eyes",
        createdAt: "2026-04-26T10:05:00Z",
        user: "chatgpt-codex-connector[bot]",
      },
    }),
    true,
  );
});

test("keeps eyes liveness active when a newer +1 remains audit-only", () => {
  assert.equal(
    codexAutoReviewLooksOngoing({
      plusOne: {
        id: "2",
        content: "+1",
        createdAt: "2026-04-26T10:05:00Z",
        user: "chatgpt-codex-connector[bot]",
      },
      eyes: {
        id: "1",
        content: "eyes",
        createdAt: "2026-04-26T10:00:00Z",
        user: "chatgpt-codex-connector[bot]",
      },
    }),
    true,
  );
});

test("keeps bootstrap open only during the initial grace period", () => {
  assert.deepEqual(
    decideBootstrapProgress({
      startedAt: "2026-04-26T10:00:00Z",
      nowMs: Date.parse("2026-04-26T10:00:30Z"),
      graceSeconds: 60,
      reactions: {
        plusOne: null,
        eyes: {
          id: "1",
          content: "eyes",
          createdAt: "2026-04-26T10:00:10Z",
          user: "chatgpt-codex-connector[bot]",
        },
      },
    }),
    {
      status: "open",
      startedAt: "2026-04-26T10:00:00Z",
      graceEndsAt: "2026-04-26T10:01:00.000Z",
      autoReviewLooksOngoing: true,
    },
  );
});

test("closes bootstrap after grace even when an eyes reaction remains ongoing", () => {
  assert.deepEqual(
    decideBootstrapProgress({
      startedAt: "2026-04-26T10:00:00Z",
      nowMs: Date.parse("2026-04-26T10:01:01Z"),
      graceSeconds: 60,
      reactions: {
        plusOne: null,
        eyes: {
          id: "1",
          content: "eyes",
          createdAt: "2026-04-26T10:00:10Z",
          user: "chatgpt-codex-connector[bot]",
        },
      },
    }),
    {
      status: "closed",
      startedAt: "2026-04-26T10:00:00Z",
      graceEndsAt: "2026-04-26T10:01:00.000Z",
      closedAt: "2026-04-26T10:01:01.000Z",
      closeReason: "bootstrap_superseded_ongoing",
      autoReviewLooksOngoing: true,
    },
  );
});

test("reconstructs an active marker when state was not patched after marker creation", () => {
  const markerBody = buildMarkerCommentBody({
    headSha: "abc123",
    runUrl: "https://example.invalid/runs/1",
    runId: "1",
    runAttempt: "1",
    attempt: 1,
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
  });
  const state = {
    version: 1,
    createdAt: "2026-04-26T10:00:00Z",
    updatedAt: "2026-04-26T10:00:00Z",
    statusHead: "abc123",
    bootstrap: { status: "closed" },
    activeMarker: null,
    history: [],
  };

  const reconciled = reconcileStateWithMarkerComment(
    state,
    {
      id: 2,
      body: markerBody,
      html_url: "https://example.invalid/comments/2",
      created_at: "2026-04-26T10:01:00Z",
      user: { login: "github-actions[bot]" },
    },
    "2026-04-26T10:02:00Z",
  );

  assert.equal(reconciled.changed, true);
  assert.equal(reconciled.state.activeMarker.id, "2");
  assert.equal(reconciled.state.activeMarker.headSha, "abc123");
});

test("does not reactivate a marker when the sticky state comment is missing", () => {
  const markerBody = buildMarkerCommentBody({
    headSha: "abc123",
    runUrl: "https://example.invalid/runs/1",
    runId: "1",
    runAttempt: "1",
    attempt: 1,
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
  });
  const state = stateFromRecoveredMarkerComment({
    markerComment: {
      id: 2,
      body: markerBody,
      html_url: "https://example.invalid/comments/2",
      created_at: "2026-04-26T10:01:00Z",
      user: { login: "github-actions[bot]" },
    },
    marker: {
      headSha: "abc123",
      runUrl: "https://example.invalid/runs/1",
      runId: "1",
      runAttempt: "1",
      attempt: 1,
      baseline: { plusOne: null, eyes: null },
      state: "waiting_ack",
    },
    now: "2026-04-26T10:02:00Z",
    statusHead: "abc123",
    runUrl: "https://example.invalid/runs/2",
    reactions: {
      plusOne: {
        id: "99",
        content: "+1",
        createdAt: "2026-04-26T10:01:30Z",
        user: "chatgpt-codex-connector[bot]",
      },
      eyes: null,
    },
    findings: { ids: ["finding-1"] },
  });

  assert.equal(state.activeMarker, null);
  assert.equal(state.history.length, 1);
  assert.equal(state.history[0].id, "2");
  assert.equal(state.history[0].outcome, "state_lost");
  assert.equal(stateNeedsFreshMarkerAfterRecovery(state), true);
  assert.equal(state.bootstrap.baseline.plusOne.id, "99");
  assert.deepEqual(
    state.bootstrap.currentHeadFindings,
    summarizeFindingsForState({ ids: ["finding-1"] }),
  );
});

test("requires a fresh recovery marker only after state-loss recovery", () => {
  assert.equal(stateNeedsFreshMarkerAfterRecovery({ activeMarker: { id: "1" }, history: [] }), false);
  assert.equal(
    stateNeedsFreshMarkerAfterRecovery({
      activeMarker: null,
      history: [{ id: "1", outcome: "missed_ack" }],
    }),
    false,
  );
  assert.equal(
    stateNeedsFreshMarkerAfterRecovery({
      activeMarker: null,
      history: [{ id: "1", outcome: "state_lost" }],
    }),
    true,
  );
});

test("requires a fresh marker when pending state never got a marker", () => {
  const baseState = {
    statusHead: "head",
    activeMarker: null,
    history: [],
    lastStatus: {
      headSha: "head",
      state: "pending",
    },
  };

  assert.equal(stateNeedsFreshMarkerAfterMissingMarker(baseState, "head"), true);
  assert.equal(
    stateNeedsFreshMarkerAfterMissingMarker({
      ...baseState,
      history: [{ headSha: "head", outcome: "missed_ack" }],
    }, "head"),
    true,
  );
  assert.equal(
    stateNeedsFreshMarkerAfterMissingMarker({
      ...baseState,
      history: [{ headSha: "head", outcome: "passed" }],
    }, "head"),
    false,
  );
  assert.equal(
    stateNeedsFreshMarkerAfterMissingMarker({
      ...baseState,
      lastStatus: { headSha: "head", state: "failure" },
    }, "head"),
    false,
  );
});

test("scheduled scans continue when either trusted state or marker exists", () => {
  const markerBody = buildMarkerCommentBody({
    headSha: "abc123",
    runUrl: "https://example.invalid/runs/1",
    runId: "1",
    runAttempt: "1",
    attempt: 1,
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
  });
  const stateBody = buildStateCommentBody({
    version: 1,
    createdAt: "2026-04-26T10:00:00Z",
    updatedAt: "2026-04-26T10:00:00Z",
    statusHead: "abc123",
    bootstrap: { status: "closed" },
    activeMarker: null,
    history: [],
  });

  assert.equal(hasTrustedGateStateOrMarker([], new Set(["github-actions[bot]"])), false);
  assert.equal(
    hasTrustedGateStateOrMarker(
      [{ id: 1, body: stateBody, user: { login: "github-actions[bot]" } }],
      new Set(["github-actions[bot]"]),
    ),
    true,
  );
  assert.equal(
    hasTrustedGateStateOrMarker(
      [{
        id: 2,
        body: markerBody,
        created_at: "2026-04-26T10:00:00Z",
        user: { login: "github-actions[bot]" },
      }],
      new Set(["github-actions[bot]"]),
    ),
    true,
  );
});

test("allows a fresh marker for no-state current-head findings", () => {
  assert.equal(
    shouldCreateFreshHeadMarker({
      allowCreateMarker: true,
      hasActiveMarker: false,
      headChanged: false,
      stateNeedsFreshMarker: true,
    }),
    true,
  );
  assert.equal(
    shouldCreateFreshHeadMarker({
      allowCreateMarker: true,
      hasActiveMarker: true,
      headChanged: true,
      stateNeedsFreshMarker: true,
    }),
    false,
  );
});

test("scheduled scans without markers still recover head changes", () => {
  assert.equal(
    shouldSkipScheduledScanWithoutMarker({
      triggerKind: "scan",
      allowCreateMarker: false,
      dependabotScheduleRecovery: false,
      hasActiveMarker: false,
      headChanged: false,
      stateNeedsFreshMarker: false,
    }),
    true,
  );
  assert.equal(
    shouldSkipScheduledScanWithoutMarker({
      triggerKind: "scan",
      allowCreateMarker: false,
      dependabotScheduleRecovery: false,
      hasActiveMarker: false,
      headChanged: true,
      stateNeedsFreshMarker: false,
    }),
    false,
  );
});

test("defers existing findings when a fresh-head marker is allowed", () => {
  assert.equal(
    shouldFailFindingsBeforeMarker({ findingsCount: 2, freshHeadMarkerAllowed: true }),
    false,
  );
  assert.equal(
    shouldFailFindingsBeforeMarker({ findingsCount: 2, freshHeadMarkerAllowed: false }),
    true,
  );
  assert.equal(
    shouldFailFindingsBeforeMarker({ findingsCount: 0, freshHeadMarkerAllowed: false }),
    false,
  );
});

test("fails closed when state and latest trusted marker disagree", () => {
  const markerBody = buildMarkerCommentBody({
    headSha: "def456",
    runUrl: "https://example.invalid/runs/2",
    runId: "2",
    runAttempt: "1",
    attempt: 2,
    baseline: { plusOne: null, eyes: null },
    state: "waiting_ack",
  });
  const state = {
    version: 1,
    createdAt: "2026-04-26T10:00:00Z",
    updatedAt: "2026-04-26T10:00:00Z",
    statusHead: "abc123",
    bootstrap: { status: "closed" },
    activeMarker: { id: "1", headSha: "abc123" },
    history: [],
  };

  assert.throws(
    () =>
      reconcileStateWithMarkerComment(
        state,
        {
          id: 2,
          body: markerBody,
          created_at: "2026-04-26T10:01:00Z",
          user: { login: "github-actions[bot]" },
        },
        "2026-04-26T10:02:00Z",
      ),
    /already tracks marker 1/,
  );
});
