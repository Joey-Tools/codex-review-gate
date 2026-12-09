import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BASE,
  CODEX_APP,
  CODEX_BOT,
  CODEX_BOT_DATABASE_ID,
  CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER,
  HEAD,
  HUMAN,
  OLD_HEAD,
  PR,
  REPOSITORY,
  REPO_ID,
  REVIEW_REQUEST_TOKEN_FIXTURES,
  TEST_MERGE,
  baseRefChangedEvent,
  canonicalRequestBody,
  cleanIssueComment,
  createGitHubMock,
  findingIssueComment,
  findingReview,
  genericComment,
  hasRequestReactionGraphQlCall,
  issueCommentEditGraphQlNode,
  jsonResponse,
  nativeReviewCompletionComment,
  officialReviewSummaryComment,
  opaqueProviderIssueComment,
  ordinaryRequest,
  reaction,
  recoveryClean,
  requestReactionGraphQlCalls,
  reviewThread,
  runGate,
  runtimeEnvironment,
  snapshot,
  verifierSelfRun,
  workflowRequest,
} from "./support/v2-gate-runtime-fixtures.mjs";

test("native review completion cannot hide opaque provider evidence", async (context) => {
  const github = createGitHubMock({ issueComments: [
    nativeReviewCompletionComment(),
    cleanIssueComment(HEAD, { body: "Unrecognised provider result; coverage is unknown." }),
  ] });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.notEqual(result.report.gateOutcome, "success");
});

test("native review completion is invalidated by a later in-progress snapshot", async (context) => {
  const completed = nativeReviewCompletionComment();
  const pending = nativeReviewCompletionComment({ review: { status: "in_progress" } });
  const github = createGitHubMock({
    issueCommentSnapshots: [[completed], [completed], [pending], [pending]],
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("native review completion does not replace an independent clean or relax ordinary edit guards", async (context) => {
  const summary = nativeReviewCompletionComment({ review: { status: "in_progress" } });
  const github = createGitHubMock({ issueComments: [summary, cleanIssueComment()] });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(github.calls.some(({ path }) => path === `/repos/${REPOSITORY}/issues/comments/290`), false);
  const edited = createGitHubMock({ issueComments: [
    nativeReviewCompletionComment(),
    cleanIssueComment(HEAD, { updated_at: "2026-08-25T08:03:00Z" }),
  ] });
  const { result: blocked } = await runGate(runtimeEnvironment(context), edited);
  assert.notEqual(blocked.report.gateOutcome, "success");
});

test("native review completion cannot veto independently valid reaction fallback", async (context) => {
  for (const withSummary of [false, true]) {
    const github = createGitHubMock({
      issueComments: [workflowRequest(), ...(withSummary ? [nativeReviewCompletionComment()] : [])],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
      nativeCompletionResponseMutator: (node) => ({ ...node,
        editor: { __typename: "User", login: "maintainer" } }),
    });
    const { result } = await runGate(runtimeEnvironment(context), github);
    assert.equal(result.report.gateOutcome, "success", result.report.reason);
    assert.equal(github.calls.some(({ body }) =>
      body?.query?.includes("CodexReviewGateNativeCompletion")), false);
  }
});

test("native review completion retains a non-summary observed in the editor readback", async (context) => {
  let reads = 0;
  const github = createGitHubMock({ issueComments: [nativeReviewCompletionComment()],
    nativeCompletionResponseMutator: (node) => ++reads === 1
      ? { ...node, body: findingIssueComment().body } : node,
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.notEqual(result.report.gateOutcome, "success");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("native review completion tolerates display and edit-clock churn", async (context) => {
  let readbacks = 0;
  const github = createGitHubMock({
    issueComments: [nativeReviewCompletionComment()],
    commentRefetchMutator: (comment) => comment.id === 290
      ? { ...comment, body: comment.body + `\nDisplay ${++readbacks}`,
        updated_at: "2026-08-25T08:10:00Z" }
      : comment,
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.ok(readbacks >= 4);
});

test("native review completion authenticates the current editor and exact GraphQL carrier", async (context) => {
  const cases = [
    ["human-editor", (node) => ({ ...node, editor: { __typename: "User", login: "maintainer" } })],
    ["other-bot-editor", (node) => ({ ...node, editor: { __typename: "Bot", login: "other-app" } })],
    ["wrong-bot-identity", (node) => ({ ...node, editor: { ...node.editor, id: "BOT_other" } })],
    ["missing-editor", (node) => ({ ...node, editor: undefined })],
    ["missing-node", () => null],
    ["wrong-node", (node) => ({ ...node, id: "IC_other" })],
    ["wrong-database-id", (node) => ({ ...node, databaseId: 999 })],
    ["wrong-pr", (node) => ({ ...node, url: node.url.replace("/17#", "/18#") })],
    ["changed-creation", (node) => ({ ...node, createdAt: "2026-08-25T07:00:00Z" })],
    ["changed-body", (node) => ({ ...node, body: nativeReviewCompletionComment({
      review: { has_any_findings: true },
    }).body })],
  ];
  for (const [suffix, mutate] of cases) {
    const github = createGitHubMock({ issueComments: [nativeReviewCompletionComment()],
      nativeCompletionResponseMutator: mutate });
    const { result } = await runGate(runtimeEnvironment(context, { suffix }), github);
    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("native review completion accepts a provably unedited original Bot body", async (context) => {
  const github = createGitHubMock({ issueComments: [nativeReviewCompletionComment()],
    nativeCompletionResponseMutator: (node) => ({ ...node,
      editor: null, lastEditedAt: null, updatedAt: node.createdAt }),
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
});

test("native review completion cannot pass changing, missing or unmarked readbacks", async (context) => {
  for (const mode of ["changed", "missing", "unmarked"]) {
    const github = createGitHubMock({
      issueComments: [nativeReviewCompletionComment()],
      requestInterceptor: ({ method, path }) => mode === "missing" && method === "GET" &&
        path === `/repos/${REPOSITORY}/issues/comments/290`
        ? jsonResponse({ message: "Not found" }, 404) : undefined,
      commentRefetchMutator: (comment) => comment.id !== 290 ? comment : ({
        ...comment,
        body: mode === "unmarked" ? findingIssueComment().body :
          nativeReviewCompletionComment({ review: { status: "in_progress" } }).body,
      }),
    });
    const { result } = await runGate(runtimeEnvironment(context), github);
    assert.notEqual(result.report.gateOutcome, "success", mode);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, mode);
  }
});

test("native review completion cannot use a later aggregate edit to cross a base retarget", async (context) => {
  const github = createGitHubMock({
    issueComments: [nativeReviewCompletionComment({ updated_at: "2026-08-25T08:10:00Z" })],
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" }),
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.notEqual(result.report.gateOutcome, "success");
});

test("native review completion created after a retarget retains the exact-head path", async (context) => {
  const github = createGitHubMock({
    issueComments: [nativeReviewCompletionComment({
      created_at: "2026-08-25T08:06:00Z", updated_at: "2026-08-25T08:07:00Z",
    })],
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" }),
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(github.calls.some(({ path }) => path === PR_BODY_REACTIONS_PATH), false);
});

const PR_BODY_REACTIONS_PATH = `/repos/${REPOSITORY}/issues/${PR}/reactions`;
const TIMED_REVIEW_COMPLETED_AT = "2026-08-25T08:06:47.057773Z";

function timedNativeReviewComment({
  completedAt = TIMED_REVIEW_COMPLETED_AT,
  rowSha = HEAD.slice(0, 7),
  review = {},
} = {}) {
  const summary = nativeReviewCompletionComment({
    review, updated_at: "2026-08-25T08:06:47Z",
  });
  const row = `| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="${completedAt}">${completedAt}</relative-time> | \`${rowSha}\` | Manual request |`;
  return { ...summary, body: [
    ...summary.body.split("\n").slice(0, 2),
    '<!-- codex-security-review:v1 {"status":"running"} -->',
    "<details>",
    "<summary><strong>Codex Review Summary</strong>: 🔄 Running</summary>",
    "",
    "| Review | Status | Commit | Review trigger |",
    "| --- | --- | --- | --- |",
    row,
    `| 🔒 **Security Review** | 🔄 **Running** since <relative-time datetime="2026-08-25T08:06:00Z">2026-08-25T08:06:00Z</relative-time> | \`${HEAD.slice(0, 7)}\` | Manual request |`,
    "",
    "</details>",
  ].join("\n") };
}

function officialPrBodyThumb(overrides = {}) {
  return reaction({
    created_at: "2026-08-25T08:06:47Z",
    user: { ...CODEX_BOT, id: CODEX_BOT_DATABASE_ID, type: "User" },
    ...overrides,
  });
}

test("an official PR-body thumbs-up and timed exact-head summary pass after retarget", async (context) => {
  const github = createGitHubMock({
    issueComments: [timedNativeReviewComment()],
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" }),
    requestInterceptor: ({ method, path, url }) => {
      if (method !== "GET" || path !== PR_BODY_REACTIONS_PATH) return undefined;
      const page = url.searchParams.get("page");
      // The official signal must be found beyond the first full page.
      return jsonResponse(page === "1" ? Array.from({ length: 100 }, (_, index) =>
        officialPrBodyThumb({ id: 1000 + index, user: HUMAN })
      ) : [officialPrBodyThumb()]);
    },
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.match(result.report.reason, /completed 2026-08-25T08:06:47\.057773Z.*official PR thumbs-up/u);
  const reads = github.calls.filter(({ path }) => path === PR_BODY_REACTIONS_PATH);
  assert.ok(reads.filter(({ search }) => search.endsWith("&page=2")).length >= 2);
  assert.deepEqual(github.requestBodies, []);
});

test("PR-body thumbs-up cannot replace a clean, current, fresh and authenticated review", async (context) => {
  const cases = [
    ["missing", {}, []],
    ["user", {}, [officialPrBodyThumb({ user: HUMAN })]],
    ["wrong-connector-account", {}, [officialPrBodyThumb({
      user: { ...CODEX_BOT, id: CODEX_BOT_DATABASE_ID + 1 },
    })]],
    ["stale-thumb", {}, [officialPrBodyThumb({ created_at: "2026-08-25T08:06:46Z" })]],
    ["newer-eyes", {}, [officialPrBodyThumb(), officialPrBodyThumb({
      id: 441, content: "eyes", created_at: "2026-08-25T08:06:48Z",
    })]],
    ["same-epoch-second", { completedAt: "2026-08-25T08:05:00.999999Z" }],
    ["earlier-review", { completedAt: "2026-08-25T08:04:59Z" }],
    ["future-review", { completedAt: "2026-08-25T08:06:48Z" }],
    ["invalid-date", { completedAt: "2026-02-31T08:06:47.057773Z" }],
    ["row-sha-mismatch", { rowSha: OLD_HEAD.slice(0, 7) }],
    ["state-sha-mismatch", { review: { commit_sha: OLD_HEAD } }],
    ["findings", { review: { has_any_findings: true, has_unresolved_findings: true } }],
    ["running", { review: { status: "running" } }],
    ["unknown-findings", { review: { has_any_findings: null } }],
    ["missing-completion-row", null],
    ["maintainer-editor", {}],
    ["real-finding", {}],
    ["pending-review", {}],
  ];
  for (const [suffix, options, reactions = [officialPrBodyThumb()]] of cases) {
    const github = createGitHubMock({
      issueComments: [
        options ? timedNativeReviewComment(options) :
          nativeReviewCompletionComment({ updated_at: "2026-08-25T08:10:00Z" }),
        ...(suffix === "real-finding" ? [findingIssueComment()] : []),
      ],
      reviews: suffix === "pending-review" ?
        [{ ...findingReview(), state: "PENDING", submitted_at: null, body: "" }] : [],
      baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" }),
      nativeCompletionResponseMutator: suffix === "maintainer-editor"
        ? (node) => ({ ...node, editor: { __typename: "User", login: "maintainer" } }) : null,
      requestInterceptor: ({ method, path }) => method === "GET" && path === PR_BODY_REACTIONS_PATH
        ? jsonResponse(reactions) : undefined,
    });
    const { result } = await runGate(runtimeEnvironment(context, { suffix }), github);
    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("a disappearing PR thumbs-up or changing timed summary never writes success", async (context) => {
  for (const suffix of ["removed-thumb", "changed-completion-time"]) {
    let reads = 0;
    const github = createGitHubMock({
      issueComments: [timedNativeReviewComment()],
      baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" }),
      nativeCompletionResponseMutator: suffix === "changed-completion-time"
        ? (node) => ({ ...node, body: node.body.replaceAll(
          TIMED_REVIEW_COMPLETED_AT, "2026-08-25T08:06:46.057773Z",
        ) }) : null,
      requestInterceptor: ({ method, path }) => method === "GET" && path === PR_BODY_REACTIONS_PATH
        ? jsonResponse(suffix === "removed-thumb" && ++reads > 1 ? [] : [officialPrBodyThumb()])
        : undefined,
    });
    const { result } = await runGate(runtimeEnvironment(context, { suffix }), github);
    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

function cleanSecurityReviewReceipt(overrides = {}) {
  return cleanIssueComment(OLD_HEAD, {
    id: 298,
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-298`,
    body: [
      "<!-- codex-review-receipt:v1 -->",
      "",
      "### 🛡️ Codex Security Review · _Automatically triggered_",
      "",
      "Security review completed. No security issues were found in this pull request.",
      "",
      `**Reviewed commit:** \`${OLD_HEAD.slice(0, 10)}\``,
      "",
      "[View security finding report](https://chatgpt.com/codex/cloud/tasks/task_example)",
      "",
      "_Only the user who started this review can view the report in Codex._",
      "",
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
    ].join("\n"),
    ...overrides,
  });
}

test("PR-body thumbs-up corroborates a timed code review beside a clean Security Review receipt", async (context) => {
  const security = cleanSecurityReviewReceipt();
  for (const [suffix, comments, expected] of [
    ["observed-security-clean", [security, timedNativeReviewComment()], "success"],
    ["security-alone", [security], "pending"],
    ["security-finding", [{ ...security, body: security.body.replace(
      "No security issues were found in this pull request.", "A security finding needs attention.",
    ) }, timedNativeReviewComment()], "pending"],
    ["extra-visible-payload", [{ ...security, body: security.body + "\nNew finding." },
      timedNativeReviewComment()], "pending"],
    ["edited-security-clean", [{ ...security, updated_at: "2026-08-25T08:10:00Z" },
      timedNativeReviewComment()], "pending"],
  ]) {
    const github = createGitHubMock({
      issueComments: comments,
      baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" }),
      requestInterceptor: ({ method, path }) => method === "GET" && path === PR_BODY_REACTIONS_PATH
        ? jsonResponse([officialPrBodyThumb()]) : undefined,
    });
    const { result } = await runGate(runtimeEnvironment(context, { suffix }), github);
    assert.equal(result.report.gateOutcome, expected, `${suffix}: ${result.report.reason}`);
  }
});

function securityInlineParentReview(commitId = OLD_HEAD, overrides = {}) {
  return {
    id: 398,
    state: "COMMENTED",
    commit_id: commitId,
    submitted_at: "2026-08-25T07:55:00Z",
    created_at: "2026-08-25T07:55:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#pullrequestreview-398`,
    user: CODEX_BOT,
    body: [
      "<!-- codex-review-receipt:v1 -->",
      "",
      "",
      "### 🛡️ Codex Security Review · _Automatically triggered_",
      "",
      "Here are some automated security review suggestions for this pull request.",
      "",
      `**Reviewed commit:** \`${commitId.slice(0, 10)}\``,
      "    ",
      "",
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
    ].join("\n"),
    ...overrides,
  };
}

test("optional Security Review inline-parent reviews and trailing clean receipts aggregate cleanly with Code Review", async (context) => {
  const priorOrdinary = ordinaryRequest({
    id: 101,
    created_at: "2026-08-25T07:50:00Z",
    updated_at: "2026-08-25T07:50:00Z",
  });
  const canonical = workflowRequest({
    id: 102,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const codeClean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 202,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const trailingSecurityClean = cleanSecurityReviewReceipt({
    id: 203,
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    body: cleanSecurityReviewReceipt().body.replace(OLD_HEAD.slice(0, 10), HEAD.slice(0, 10)),
  });

  // Exact PR #282 shape: historical Security Review inline-parent reviews plus a
  // clean Security Review arriving after the current-head Code Review clean.
  const pr282GitHub = createGitHubMock({
    issueComments: [priorOrdinary, canonical, codeClean, trailingSecurityClean],
    reviews: [
      securityInlineParentReview(OLD_HEAD, { id: 398, submitted_at: "2026-08-25T07:40:00Z" }),
      securityInlineParentReview(OLD_HEAD, { id: 399, submitted_at: "2026-08-25T07:55:00Z" }),
    ],
  });
  const { result: pr282Result } = await runGate(
    runtimeEnvironment(context, { suffix: "pr282-security-inline-and-trailing-clean" }),
    pr282GitHub,
  );
  assert.equal(pr282Result.exitCode, 0, pr282Result.report.reason);
  assert.equal(pr282Result.report.gateOutcome, "success", pr282Result.report.reason);
  assert.equal(pr282Result.report.counts.indeterminate, 0);

  // Absent Security Review never blocks Code Review.
  const noSecurityGitHub = createGitHubMock({
    issueComments: [canonical, codeClean],
  });
  const { result: noSecurityResult } = await runGate(
    runtimeEnvironment(context, { suffix: "security-absent-optional" }),
    noSecurityGitHub,
  );
  assert.equal(noSecurityResult.report.gateOutcome, "success", noSecurityResult.report.reason);

  // Security Review alone (inline-parent or clean on current HEAD) never satisfies Code Review.
  const securityOnlyGitHub = createGitHubMock({
    issueComments: [canonical, trailingSecurityClean],
    reviews: [securityInlineParentReview(HEAD, { id: 400, submitted_at: "2026-08-25T08:02:30Z" })],
  });
  const { result: securityOnlyResult } = await runGate(
    runtimeEnvironment(context, { suffix: "security-alone-never-passes-code-review" }),
    securityOnlyGitHub,
  );
  assert.equal(securityOnlyResult.report.gateOutcome, "pending", securityOnlyResult.report.reason);
});

test("Security Review blockers identify the Security Review lane in reason and unblock guidance", async (context) => {
  const canonical = workflowRequest({
    id: 102,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const codeClean = cleanIssueComment(HEAD, {
    id: 202,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });

  // Code Review passed, but a Security Review PR review is malformed -> explicit Security Review unblock guidance.
  const malformedSecurityReview = securityInlineParentReview(OLD_HEAD, {
    id: 401,
    body: `${securityInlineParentReview(OLD_HEAD).body}\nUnexpected extra payload.`,
  });
  const securityOnlyBlockerEnv = runtimeEnvironment(context, { suffix: "security-review-blocker-guidance" });
  const { result: secBlocker } = await runGate(
    securityOnlyBlockerEnv,
    createGitHubMock({
      issueComments: [canonical, codeClean],
      reviews: [malformedSecurityReview],
    }),
  );
  assert.equal(secBlocker.report.gateOutcome, "pending");
  assert.equal(secBlocker.report.counts.indeterminate, 1);
  assert.match(secBlocker.report.reason, /^Codex Security Review evidence is invalid or incomplete:/u);
  assert.match(secBlocker.nextAction, new RegExp(`Codex Security Review is blocking on PR #${PR}`, "u"));
  assert.match(secBlocker.nextAction, /@codex security review/u);
  const summaryText = readFileSync(securityOnlyBlockerEnv.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summaryText, new RegExp(`Steps to unblock: Codex Security Review is blocking on PR \\\\#${PR}`, "u"));

  // Code Review passed, but an official Security Review comment was edited -> explicit edited Security Review guidance.
  const editedSecurityComment = cleanSecurityReviewReceipt({
    id: 204,
    created_at: "2026-08-25T08:02:30Z",
    updated_at: "2026-08-25T08:05:00Z",
  });
  const { result: editedSecBlocker } = await runGate(
    runtimeEnvironment(context, { suffix: "edited-security-comment-guidance" }),
    createGitHubMock({
      issueComments: [canonical, codeClean, editedSecurityComment],
    }),
  );
  assert.equal(editedSecBlocker.report.gateOutcome, "pending");
  assert.match(editedSecBlocker.report.reason, /Edited Codex Security Review issue comment/u);
  assert.match(editedSecBlocker.nextAction, new RegExp(`Codex Security Review is blocking on PR #${PR}.*edited`, "iu"));

  // Both Code Review and Security Review blocked -> unblock guidance names both.
  const { result: dualBlocker } = await runGate(
    runtimeEnvironment(context, { suffix: "both-lanes-blocked-guidance" }),
    createGitHubMock({
      issueComments: [canonical],
      reviews: [malformedSecurityReview],
    }),
  );
  assert.equal(dualBlocker.report.gateOutcome, "pending");
  assert.match(dualBlocker.report.reason, /Codex Security Review blocker:/u);
  assert.match(dualBlocker.nextAction, new RegExp(`separate Codex Security Review blocker on PR #${PR}`, "u"));

  // A strictly newer unedited exact-head clean Security Review receipt supersedes an
  // unedited historical malformed Security Review artifact once its commit resolves to HEAD.
  const newerHeadSecurityClean = cleanSecurityReviewReceipt({
    id: 205,
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    body: cleanSecurityReviewReceipt().body.replace(OLD_HEAD.slice(0, 10), HEAD.slice(0, 10)),
  });
  const supersededGitHub = createGitHubMock({
    issueComments: [canonical, codeClean, newerHeadSecurityClean],
    reviews: [malformedSecurityReview],
  });
  const { result: superseded } = await runGate(
    runtimeEnvironment(context, { suffix: "security-malformed-superseded-by-head-clean" }),
    supersededGitHub,
  );
  assert.equal(superseded.report.gateOutcome, "success", superseded.report.reason);
  assert.equal(superseded.report.counts.indeterminate, 0);
  assert.ok(
    supersededGitHub.calls.some(({ path }) => path.endsWith(`/commits/${HEAD.slice(0, 10)}`)),
    "short SHA on superseding Security Review clean must resolve via GitHub commits API",
  );

  // Ambiguous short SHA on the clean Security Review receipt must not supersede.
  const { result: ambiguousSuper } = await runGate(
    runtimeEnvironment(context, { suffix: "security-malformed-ambiguous-clean-ref" }),
    createGitHubMock({
      issueComments: [canonical, codeClean, newerHeadSecurityClean],
      reviews: [malformedSecurityReview],
      commitResolution: () => ({ status: 422, message: "ambiguous short ref" }),
    }),
  );
  assert.equal(ambiguousSuper.report.gateOutcome, "pending");

  // Edited Security Review comment is never superseded even by a newer exact-head clean,
  // and guidance explicitly requires a replacement PR.
  const { result: editedNotSuperseded } = await runGate(
    runtimeEnvironment(context, { suffix: "security-edited-never-superseded" }),
    createGitHubMock({
      issueComments: [canonical, codeClean, editedSecurityComment, newerHeadSecurityClean],
    }),
  );
  assert.equal(editedNotSuperseded.report.gateOutcome, "pending");
  assert.equal(editedNotSuperseded.report.requiresReplacementPr, true);
  assert.match(editedNotSuperseded.nextAction, /replacement PR/u);
});

test("an independent post-retarget clean never depends on reading PR reactions", async (context) => {
  const github = createGitHubMock({
    issueComments: [timedNativeReviewComment(), cleanIssueComment(HEAD, {
      created_at: "2026-08-25T08:06:45Z", updated_at: "2026-08-25T08:06:45Z",
    })],
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" }),
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(github.calls.some(({ path }) => path === PR_BODY_REACTIONS_PATH), false);
});

test("native review completion suppresses controller POST and reruns only the protected verifier", async (context) => {
  for (const eventName of ["workflow_dispatch", "workflow_run"]) {
    for (const existingRequest of [false, true]) {
      const github = createGitHubMock({ issueComments: [
        ...(existingRequest ? [workflowRequest()] : []), nativeReviewCompletionComment(),
      ] });
      const environment = runtimeEnvironment(context, { operation: "begin-review", eventName });
      environment.REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessA;
      const { result } = await runGate(environment, github);
      assert.equal(result.report.gateOutcome, "pending", result.report.reason);
      assert.deepEqual(github.requestBodies, [], `${eventName}: no additional review request`);
      assert.equal(github.authCalls.some(({ path }) => path === "/user"), false,
        "adoption does not resolve or use the optional request-author token");
      assert.equal(github.rerunRequests.length, 1, result.report.reason);
    }
  }
});

test("native review completion leaves in-flight canonical request adoption unchanged", async (context) => {
  const github = createGitHubMock({ issueComments: [
    workflowRequest(), nativeReviewCompletionComment({ review: { status: "in_progress" } }),
  ] });
  const { result } = await runGate(runtimeEnvironment(context, {
    eventName: "workflow_run", operation: "begin-review",
  }), github);
  assert.equal(result.report.gateOutcome, "pending");
  assert.deepEqual(github.requestBodies, []);
  assert.deepEqual(github.rerunRequests, []);
});

test("native review completion changing during controller adoption never posts", async (context) => {
  const github = createGitHubMock({
    issueComments: [nativeReviewCompletionComment()],
    commentRefetchMutator: (comment) => comment.id === 290
      ? { ...comment, body: nativeReviewCompletionComment({
        review: { status: "in_progress" },
      }).body } : comment,
  });
  const { result } = await runGate(runtimeEnvironment(context, {
    eventName: "workflow_run", operation: "begin-review",
  }), github);
  assert.notEqual(result.report.gateOutcome, "success");
  assert.deepEqual(github.requestBodies, []);
  assert.deepEqual(github.rerunRequests, []);
});

test("native review completion cannot erase an observed non-summary finding", async (context) => {
  const native = nativeReviewCompletionComment();
  const finding = findingIssueComment(HEAD, { id: native.id,
    html_url: native.html_url, created_at: native.created_at });
  const github = createGitHubMock({
    issueCommentSnapshots: [[native], [finding], [native], [native]],
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.notEqual(result.report.gateOutcome, "success");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("summary creation, edits, and disappearance do not destabilize complete snapshots", async (context) => {
  const request = workflowRequest();
  const clean = cleanIssueComment(HEAD);
  const summaryCreated = officialReviewSummaryComment({
    id: 295,
    created_at: "2026-08-25T08:01:30Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const summaryEdited = officialReviewSummaryComment({
    id: summaryCreated.id,
    status: "Unknown",
    reviewedSha: "",
    created_at: summaryCreated.created_at,
    updated_at: "2026-08-25T08:03:00Z",
  });
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [request, clean],
      [request, clean, summaryCreated],
      [request, clean, summaryEdited],
      [request, clean],
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "official-summary-snapshot-churn",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" && path === `/repos/${REPOSITORY}/issues/${PR}/comments`
    ).length,
    4,
    "all opening/closing inventories across the two outer stabilization rounds were read",
  );
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" && path === `/repos/${REPOSITORY}/pulls/${PR}`
    ).length,
    5,
    "stable snapshots do not add a pull-request metadata read when counts already match",
  );
  assert.equal(
    github.calls.some(({ method, path }) =>
      method === "GET" && path === `/repos/${REPOSITORY}/issues/comments/${summaryCreated.id}`
    ),
    false,
    "recognized summary was not directly refetched while present",
  );
  assert.equal(hasRequestReactionGraphQlCall(github, summaryCreated.id), false);
});

test("an official summary arriving before the opening inventory rebinds its count authority", async (context) => {
  const summary = officialReviewSummaryComment({
    id: 309,
    created_at: "2026-08-25T08:01:30Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const comments = [workflowRequest(), cleanIssueComment(HEAD), summary];
  const github = createGitHubMock({
    issueCommentSnapshots: [comments, comments],
    // The verifier's initial PR read and the first snapshot's opening read
    // precede the summary; the first complete REST inventory sees it.
    pullRequestSequence: [
      { comments: 2 },
      { comments: 2 },
      { comments: 3 },
      { comments: 3 },
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "official-summary-before-opening-inventory",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" && path === `/repos/${REPOSITORY}/issues/${PR}/comments`
    ).length,
    4,
    "the count reconciliation avoids discarding and retrying the complete opening snapshot",
  );
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" && path === `/repos/${REPOSITORY}/pulls/${PR}`
    ).length,
    6,
    "only the mismatched opening count adds a fresh metadata read",
  );
});

test("opening count reconciliation rejects head or base scope drift on its metadata reread", async (context) => {
  const summary = officialReviewSummaryComment({
    id: 312,
    created_at: "2026-08-25T08:01:30Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const comments = [workflowRequest(), cleanIssueComment(HEAD), summary];

  for (const [suffix, scopeChange] of [
    ["head", { headSha: "d".repeat(40) }],
    ["base", { baseSha: "e".repeat(40) }],
  ]) {
    let issueInventoryReads = 0;
    let openingRefetchSeen = false;
    let injectedScopeChange = false;
    const github = createGitHubMock({
      issueCommentSnapshots: [comments, comments],
      pullRequestSequence: [{ comments: 2 }, { comments: 2 }, { comments: 3 }],
      requestInterceptor: ({ method, path }) => {
        if (
          method === "GET" &&
          path === `/repos/${REPOSITORY}/issues/${PR}/comments`
        ) {
          issueInventoryReads += 1;
        }
        if (
          method === "GET" &&
          path === `/repos/${REPOSITORY}/issues/comments/201` &&
          issueInventoryReads === 1
        ) {
          openingRefetchSeen = true;
        }
        if (
          method === "GET" &&
          path === `/repos/${REPOSITORY}/pulls/${PR}` &&
          openingRefetchSeen &&
          issueInventoryReads === 1 &&
          !injectedScopeChange
        ) {
          injectedScopeChange = true;
          return jsonResponse({
            number: PR,
            merge_commit_sha: TEST_MERGE,
            state: "open",
            draft: false,
            merged: false,
            merged_at: null,
            comments: 3,
            commits: 1,
            user: HUMAN,
            head: {
              sha: scopeChange.headSha || HEAD,
              ref: "feature",
              repo: { id: REPO_ID, full_name: REPOSITORY },
              user: HUMAN,
            },
            base: {
              sha: scopeChange.baseSha || BASE,
              ref: "main",
              repo: { id: REPO_ID, full_name: REPOSITORY },
            },
          });
        }
        return undefined;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `official-summary-opening-scope-drift-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(injectedScopeChange, true, `${suffix}: opening metadata was re-read`);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    if (suffix === "head") {
      assert.notEqual(result.report.gateOutcome, "success", suffix);
    } else {
      assert.equal(result.report.gateOutcome, "success", result.report.reason);
      assert.equal(
        github.calls.filter(({ method, path }) =>
          method === "GET" && path === `/repos/${REPOSITORY}/issues/${PR}/comments`
        ).length,
        5,
        "base drift aborts the opening snapshot before its closing inventory; recovery needs two fresh stable snapshots",
      );
    }
  }
});

test("opening count reconciliation rejects a non-summary arrival after its REST inventory", async (context) => {
  const summary = officialReviewSummaryComment({
    id: 310,
    created_at: "2026-08-25T08:01:30Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const openingComments = [workflowRequest(), cleanIssueComment(HEAD), summary];
  const finding = findingIssueComment(HEAD, {
    id: 311,
    created_at: "2026-08-25T08:05:00Z",
    updated_at: "2026-08-25T08:05:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-311`,
  });
  const commentsAfterFindingArrives = [...openingComments, finding];
  const github = createGitHubMock({
    issueCommentSnapshots: [
      openingComments,
      commentsAfterFindingArrives,
      commentsAfterFindingArrives,
      commentsAfterFindingArrives,
    ],
    // The fresh metadata read after the first inventory observes the real
    // comment's arrival, so its raw count cannot be bound to that older list.
    pullRequestSequence: [
      { comments: 2 },
      { comments: 2 },
      { comments: 4 },
      { comments: 4 },
      { comments: 4 },
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "official-summary-count-does-not-hide-real-arrival",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.counts.unresolved, 1);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" && path === `/repos/${REPOSITORY}/issues/${PR}/comments`
    ).length,
    3,
    "the count disagreement retries, then evaluates the complete inventory containing the finding",
  );
});

test("trusted summary transport omissions do not change complete comment inventories", async (context) => {
  const request = workflowRequest();
  const clean = cleanIssueComment(HEAD);
  const summary = officialReviewSummaryComment({
    id: 306,
    created_at: "2026-08-25T08:00:30Z",
    updated_at: "2026-08-25T08:00:30Z",
  });

  const omittedFromHistory = createGitHubMock({
    issueComments: [request, summary, clean],
    deletedCommentResponseMutator: (response, { commentCursor, includeComments, snapshotIndex }) => {
      if (!includeComments || commentCursor !== null || snapshotIndex === 0) {
        return response;
      }
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.comments;
      connection.nodes = connection.nodes.filter(
        ({ databaseId }) => String(databaseId) !== String(summary.id),
      );
      connection.totalCount = connection.nodes.length;
      connection.pageInfo = { hasNextPage: false, endCursor: null };
      return mutated;
    },
  });
  const omittedEnvironment = runtimeEnvironment(context, {
    suffix: "official-summary-graphql-omission",
  });
  const { result: omittedResult } = await runGate(omittedEnvironment, omittedFromHistory);
  assert.equal(omittedResult.exitCode, 0, omittedResult.report.reason);
  assert.equal(omittedResult.report.gateOutcome, "success");
  assert.equal(omittedResult.report.counts.indeterminate, 0);
  assert.equal(omittedFromHistory.statusWrites.some(({ state }) => state === "success"), false);

  const historyOnly = createGitHubMock({
    issueCommentSnapshots: [
      [request, summary, clean],
      [request, clean],
      [request, clean],
    ],
    deletedCommentResponseMutator: (response, { commentCursor, includeComments, snapshotIndex }) => {
      if (!includeComments || commentCursor !== null || snapshotIndex === 0) {
        return response;
      }
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.comments;
      if (!connection.nodes.some(({ databaseId }) =>
        String(databaseId) === String(summary.id)
      )) {
        connection.nodes.push(issueCommentEditGraphQlNode(summary));
        connection.totalCount = connection.nodes.length;
        connection.pageInfo = { hasNextPage: false, endCursor: null };
      }
      return mutated;
    },
  });
  const historyOnlyEnvironment = runtimeEnvironment(context, {
    suffix: "official-summary-known-id-history-only",
  });
  const { result: historyOnlyResult } = await runGate(historyOnlyEnvironment, historyOnly);
  assert.equal(historyOnlyResult.exitCode, 0, historyOnlyResult.report.reason);
  assert.equal(historyOnlyResult.report.executionHealth, "healthy");
  assert.equal(historyOnlyResult.report.gateOutcome, "success");
  assert.equal(historyOnlyResult.report.counts.indeterminate, 0);
  assert.equal(historyOnly.statusWrites.some(({ state }) => state === "success"), false);

  const unknownHistorySummary = officialReviewSummaryComment({
    id: 308,
    created_at: "2026-08-25T08:00:45Z",
    updated_at: "2026-08-25T08:00:45Z",
  });
  const graphQlOnly = createGitHubMock({
    issueComments: [request, clean],
    deletedCommentResponseMutator: (response, { commentCursor, includeComments }) => {
      if (!includeComments || commentCursor !== null) return response;
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.comments;
      if (!connection.nodes.some(({ databaseId }) =>
        String(databaseId) === String(unknownHistorySummary.id)
      )) {
        connection.nodes.push(issueCommentEditGraphQlNode(unknownHistorySummary));
        connection.totalCount = connection.nodes.length;
        connection.pageInfo = { hasNextPage: false, endCursor: null };
      }
      return mutated;
    },
  });
  const graphQlOnlyEnvironment = runtimeEnvironment(context, {
    suffix: "official-summary-new-graphql-only-id",
  });
  const { result: graphQlOnlyResult } = await runGate(graphQlOnlyEnvironment, graphQlOnly);
  assert.notEqual(graphQlOnlyResult.report.gateOutcome, "success");
  assert.equal(graphQlOnly.statusWrites.some(({ state }) => state === "success"), false);
});

test("summary activity does not make canonical second-request recovery ambiguous", async (context) => {
  const secondRequest = workflowRequest({
    id: 301,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:11:00Z",
    updated_at: "2026-08-25T08:11:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-301`,
  });
  const summary = officialReviewSummaryComment({
    id: 296,
    status: "Completed",
    reviewedSha: HEAD.slice(0, 7),
    created_at: "2026-08-25T08:11:30Z",
    updated_at: "2026-08-25T08:11:30Z",
  });

  for (const includeSummary of [false, true]) {
    const comments = [ordinaryRequest(), cleanIssueComment(HEAD), secondRequest];
    if (includeSummary) comments.push(summary);
    comments.push(recoveryClean());
    const github = createGitHubMock({
      issueComments: comments,
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `official-summary-canonical-recovery-${includeSummary ? "with" : "without"}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, `${includeSummary}: ${result.report.reason}`);
    assert.equal(result.report.executionHealth, "healthy", String(includeSummary));
    assert.equal(result.report.gateOutcome, "success", String(includeSummary));
    assert.equal(result.report.recoveryCode, "none", String(includeSummary));
    if (includeSummary) {
      assert.equal(
        github.calls.some(({ method, path }) =>
          method === "GET" && path === `/repos/${REPOSITORY}/issues/comments/${summary.id}`
        ),
        false,
      );
      assert.equal(hasRequestReactionGraphQlCall(github, summary.id), false);
    }
  }
});

test("summary provenance cannot hide provider errors or override unresolved threads", async (context) => {
  const forgedSummaries = [
    ["wrong-app", {
      user: CODEX_BOT,
      app: null,
      performed_via_github_app: { slug: "untrusted-app" },
    }],
    ["wrong-author", {
      user: { login: "lookalike-reviewer[bot]", type: "Bot" },
      app: CODEX_APP,
      performed_via_github_app: CODEX_APP,
    }],
  ];

  for (const [suffix, identity] of forgedSummaries) {
    const forged = officialReviewSummaryComment({
      id: suffix === "wrong-app" ? 297 : 298,
      ...identity,
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    });
    const github = createGitHubMock({
      issueComments: [
        workflowRequest(),
        forged,
        cleanIssueComment(HEAD, {
          id: 203,
          created_at: "2026-08-25T08:05:00Z",
          updated_at: "2026-08-25T08:05:00Z",
        }),
      ],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `official-summary-invalid-provenance-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.counts.indeterminate > 0, true, suffix);
    assert.match(result.report.reason, /invalid Bot\/App provenance/iu, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }

  const editedFinding = findingIssueComment(HEAD, {
    id: 299,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const editedClean = cleanIssueComment(HEAD, {
    id: 300,
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:04:00Z",
  });
  const findingSummary = officialReviewSummaryComment({
    id: 302,
    created_at: "2026-08-25T08:00:30Z",
    updated_at: "2026-08-25T08:00:30Z",
  });
  const findingGitHub = createGitHubMock({
    issueComments: [workflowRequest(), findingSummary, editedFinding, editedClean],
  });
  const findingEnvironment = runtimeEnvironment(context, {
    suffix: "official-summary-edited-finding-protection",
  });
  const { result: findingResult } = await runGate(findingEnvironment, findingGitHub);
  assert.notEqual(findingResult.report.gateOutcome, "success");
  assert.equal(
    findingResult.report.counts.unresolved > 0 ||
      findingResult.report.counts.indeterminate > 0,
    true,
    findingResult.report.reason,
  );
  assert.equal(findingGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const threadSummary = officialReviewSummaryComment({
    id: 303,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const threadGitHub = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD), threadSummary],
    reviewThreads: [reviewThread({ id: "PRRT_summary_unresolved", isResolved: false })],
  });
  const threadEnvironment = runtimeEnvironment(context, {
    suffix: "official-summary-unresolved-thread-protection",
  });
  const { result: threadResult } = await runGate(threadEnvironment, threadGitHub);
  assert.equal(threadResult.report.gateOutcome, "success", threadResult.report.reason);
  assert.equal(threadResult.report.reviewThreads.status, "not_read");
  assert.equal(threadResult.report.reviewThreads.unresolved, "unknown");
});

test("a trusted summary ID cannot waive current REST provenance drift", async (context) => {
  const trusted = officialReviewSummaryComment({
    id: 307,
    created_at: "2026-08-25T08:00:30Z",
    updated_at: "2026-08-25T08:00:30Z",
  });
  const provenanceDrift = {
    ...trusted,
    app: null,
    performed_via_github_app: null,
  };
  const request = workflowRequest();
  const clean = cleanIssueComment(HEAD);
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [request, trusted, clean],
      [request, provenanceDrift, clean],
      [request, provenanceDrift, clean],
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "official-summary-provenance-drift",
  });
  const { result } = await runGate(environment, github);

  assert.notEqual(result.report.gateOutcome, "success");
  assert.equal(
    result.report.counts.indeterminate > 0 || result.report.gateOutcome === "failure",
    true,
    result.report.reason,
  );
  assert.match(result.report.reason, /invalid Bot\/App provenance/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a remembered summary ID is reclassified when its current body becomes a finding", async (context) => {
  const summary = officialReviewSummaryComment({
    id: 313,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const findingBody = findingIssueComment(HEAD).body;
  const finding = findingIssueComment(HEAD, {
    id: summary.id,
    body: `${findingBody}\n\nPreviously emitted marker: ${CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER}`,
    created_at: summary.created_at,
    updated_at: "2026-08-25T08:05:00Z",
    html_url: summary.html_url,
  });
  const request = workflowRequest();
  const clean = cleanIssueComment(HEAD);
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [request, clean, summary],
      [request, clean, finding],
      [request, clean, finding],
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "remembered-summary-id-becomes-finding",
  });
  const { result } = await runGate(environment, github);

  assert.notEqual(result.report.gateOutcome, "success", result.report.reason);
  assert.ok(
    result.report.counts.unresolved > 0 || result.report.counts.indeterminate > 0,
    result.report.reason,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a summary ID cannot hide an unmarked GraphQL history edit", async (context) => {
  const summary = officialReviewSummaryComment({
    id: 314,
    created_at: "2026-08-25T08:00:30Z",
    updated_at: "2026-08-25T08:00:30Z",
  });
  const request = workflowRequest();
  const clean = cleanIssueComment(HEAD);
  const opaqueBody = opaqueProviderIssueComment({ id: summary.id }).body;
  const github = createGitHubMock({
    issueComments: [request, summary, clean],
    deletedCommentResponseMutator: (response, { commentCursor, includeComments }) => {
      if (!includeComments || commentCursor !== null) return response;
      const mutated = structuredClone(response);
      const connection = mutated.data.repository.pullRequest.comments;
      const historyNode = connection.nodes.find(({ databaseId }) =>
        String(databaseId) === String(summary.id)
      );
      if (historyNode) historyNode.body = opaqueBody;
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "summary-id-unmarked-graphql-history",
  });
  const { result } = await runGate(environment, github);

  assert.notEqual(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("review carrier failures stay handled while REST issue-comment inventory is delayed", async (context) => {
  const cases = [
    {
      suffix: "review-list",
      rejects: ({ method, path }) =>
        method === "GET" && path === `/repos/${REPOSITORY}/pulls/${PR}/reviews`,
    },
  ];

  for (const { suffix, rejects } of cases) {
    const events = [];
    let delayedInventories = 0;
    let rejectedReads = 0;
    const github = createGitHubMock({
      issueComments: [workflowRequest()],
      requestInterceptor: async (request) => {
        if (request.method === "GET" &&
            request.path === `/repos/${REPOSITORY}/issues/${PR}/comments` &&
            delayedInventories++ === 0) {
          events.push("inventory-started");
          await new Promise((resolve) => setTimeout(resolve, 25));
          events.push("inventory-finished");
          return undefined;
        }
        if (rejects(request)) {
          rejectedReads += 1;
          events.push("carrier-rejected");
          return jsonResponse({ message: `synthetic ${suffix} failure` }, 502);
        }
        return undefined;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `delayed-comments-${suffix}-rejection`,
    });
    const { result } = await runGate(environment, github);

    assert.ok(rejectedReads > 0, suffix);
    assert.ok(events.indexOf("inventory-started") >= 0, suffix);
    assert.ok(events.indexOf("carrier-rejected") < events.indexOf("inventory-finished"), suffix);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("fixed default and expanded profiles fail closed at aggregate snapshot caps", async (context) => {
  const defaultComments = Array.from({ length: 2_100 }, (_, index) =>
    genericComment(index + 1));
  const defaultGitHub = createGitHubMock({ issueComments: defaultComments });
  const defaultEnvironment = runtimeEnvironment(context, { suffix: "default-cap" });
  const { result: defaultResult } = await runGate(defaultEnvironment, defaultGitHub);
  assert.equal(defaultResult.exitCode, 1);
  assert.equal(defaultResult.report.executionHealth, "unhealthy");
  assert.equal(defaultResult.report.gateOutcome, "pending");
  assert.equal(defaultResult.report.recoveryCode, "use_expanded_limits");

  const expandedComments = Array.from({ length: 10_100 }, (_, index) =>
    genericComment(index + 1));
  const expandedGitHub = createGitHubMock({ issueComments: expandedComments });
  const expandedEnvironment = runtimeEnvironment(context, { suffix: "expanded-cap" });
  expandedEnvironment.LIMITS_PROFILE = "expanded";
  const { result: expandedResult } = await runGate(expandedEnvironment, expandedGitHub);
  assert.equal(expandedResult.exitCode, 1);
  assert.equal(expandedResult.report.recoveryCode, "raise_protected_limit");
});

test("direct exact-head clean avoids irrelevant aggregate reaction pages", async (context) => {
  const historicalRequests = Array.from({ length: 5 }, (_, index) =>
    ordinaryRequest({
      id: 1_000 + index,
      created_at: `2026-08-25T07:0${index}:00Z`,
      updated_at: `2026-08-25T07:0${index}:00Z`,
      html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-${1_000 + index}`,
    }));
  const requestComments = [...historicalRequests, workflowRequest()];
  const reactionsByCommentId = new Map(requestComments.map((comment) => [
    String(comment.id),
    Array.from({ length: 25 }, (_, index) => reaction({
      id: comment.id * 100 + index,
      user: HUMAN,
      created_at: "2026-08-25T07:00:00Z",
    })),
  ]));
  const github = createGitHubMock({
    issueComments: [
      ...historicalRequests,
      workflowRequest(),
      cleanIssueComment(HEAD),
    ],
    reactionsByCommentId,
    reactionGraphQlPageSize: 1,
  });
  const environment = runtimeEnvironment(context, { suffix: "default-page-budget-over-20" });
  const { result } = await runGate(environment, github);
  const reactionPages = requestReactionGraphQlCalls(github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(reactionPages.length, 0, "direct clean does not acquire request reactions");
  for (const { body } of reactionPages) {
    assert.ok(
      Object.keys(body.variables).filter((key) => /^nodeId\d+$/u.test(key)).length <= 8,
      "each reaction request remains within the fixed batch size",
    );
  }
  const requestIds = new Set(requestComments.map(({ id }) => String(id)));
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" && [...requestIds].some((id) =>
        path === `/repos/${REPOSITORY}/issues/comments/${id}/reactions`
      )
    ).length,
    0,
    "selected requests no longer cause one REST reaction GET per request page",
  );
});

test("request reaction reads batch nine exact comments into two measured GraphQL calls per carrier inventory", async (context) => {
  const requests = Array.from({ length: 9 }, (_, index) => {
    const id = 101 + index;
    return ordinaryRequest({
      id,
      created_at: `2026-08-25T08:${String(index).padStart(2, "0")}:00Z`,
      updated_at: `2026-08-25T08:${String(index).padStart(2, "0")}:00Z`,
      html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-${id}`,
    });
  });
  const reactionsByCommentId = new Map(requests.map(({ id }) => [String(id), [
    reaction({
      id: 20_000 + id,
      user: HUMAN,
      created_at: "2026-08-25T09:00:00Z",
    }),
  ]]));
  const github = createGitHubMock({ issueComments: requests, reactionsByCommentId });
  const environment = runtimeEnvironment(context, { suffix: "batched-nine-requests" });
  const { result } = await runGate(environment, github);
  const reactionCalls = requestReactionGraphQlCalls(github);

  assert.notEqual(result.report.gateOutcome, "success");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
  assert.equal(
    reactionCalls.length,
    4,
    "two batched reads in each of two fresh carrier inventories",
  );
  const callsPerComment = new Map(requests.map(({ id }) => [String(id), 0]));
  for (const { body } of reactionCalls) {
    const nodeIds = Object.entries(body.variables || {})
      .filter(([name]) => /^nodeId\d+$/u.test(name))
      .map(([, value]) => value);
    assert.ok(nodeIds.length > 0 && nodeIds.length <= 8);
    for (const nodeId of nodeIds) {
      const id = nodeId.replace(/^IC_test_/u, "");
      callsPerComment.set(id, (callsPerComment.get(id) || 0) + 1);
    }
  }
  assert.deepEqual([...callsPerComment.values()], Array(9).fill(2));
  const requestIds = new Set(requests.map(({ id }) => String(id)));
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" && [...requestIds].some((id) =>
        path === `/repos/${REPOSITORY}/issues/comments/${id}/reactions`
      )
    ).length,
    0,
    "the former nine-by-two independent REST first-page reads are gone",
  );
  assert.ok(reactionCalls.length < requests.length * 2);
});

test("expanded limits do not add reaction reads to the direct clean basis", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reactionsByCommentId: new Map([["101", Array.from({ length: 30 }, (_, index) =>
      reaction({
        id: 7_000 + index,
        user: HUMAN,
        created_at: "2026-08-25T07:00:00Z",
      }))]]),
    reactionGraphQlPageSize: 1,
  });
  const environment = runtimeEnvironment(context, {
    suffix: "expanded-page-budget-over-100",
    limitsProfile: "expanded",
  });
  const { result } = await runGate(environment, github);
  const reactionPages = requestReactionGraphQlCalls(github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(reactionPages.length, 0, "direct clean does not acquire request reactions");
});

test("default page-budget exhaustion recommends expanded limits without writing success", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(OLD_HEAD)],
    reactionsByCommentId: new Map([["101", Array.from({ length: 101 }, (_, index) =>
      reaction({ id: 8_000 + index, user: HUMAN }))]]),
    reactionGraphQlPageSize: 1,
  });
  const environment = runtimeEnvironment(context, { suffix: "default-page-budget-exhausted" });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "use_expanded_limits");
  assert.match(result.report.reason, /101.*100|100.*101/u);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("expanded page-budget exhaustion reports the protected limit without writing success", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(OLD_HEAD)],
    reactionsByCommentId: new Map([["101", Array.from({ length: 501 }, (_, index) =>
      reaction({ id: 9_000 + index, user: HUMAN }))]]),
    reactionGraphQlPageSize: 1,
  });
  const environment = runtimeEnvironment(context, {
    suffix: "expanded-page-budget-exhausted",
    limitsProfile: "expanded",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "raise_protected_limit");
  assert.match(result.report.reason, /501.*500|500.*501/u);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("unsupported scope is unhealthy/not_applicable and receives no status write", async (context) => {
  for (const [suffix, mockOptions, environmentOptions, mutateEnvironment] of [
    ["fork", { pullRequestOverrides: {
      head: { repo: { id: 99, full_name: "someone/fork" } },
    } }, {}],
    ["draft", { pullRequestOverrides: { draft: true } }, {}],
    ["base", { pullRequestOverrides: { base: { ref: "release" } } }, {}],
    ["ghes", {}, { serverUrl: "https://ghe.example.test" }],
    ["windows", {}, {}, (environment) => { environment.RUNNER_OS = "Windows"; }],
    ["windows-self-hosted", {}, {}, (environment) => {
      environment.RUNNER_OS = "Windows";
      environment.RUNNER_ENVIRONMENT = "self-hosted";
    }],
    ["macos-hosted", {}, {}, (environment) => { environment.RUNNER_OS = "macOS"; }],
    ["macos-self-hosted", {}, {}, (environment) => {
      environment.RUNNER_OS = "macOS";
      environment.RUNNER_ENVIRONMENT = "self-hosted";
    }],
    ["unknown-runner-environment", {}, {}, (environment) => {
      environment.RUNNER_ENVIRONMENT = "custom";
    }],
    ["missing-runner-environment", {}, {}, (environment) => {
      delete environment.RUNNER_ENVIRONMENT;
    }],
    ["missing-runner-os", {}, {}, (environment) => {
      delete environment.RUNNER_OS;
    }],
  ]) {
    const github = createGitHubMock(mockOptions);
    const environment = runtimeEnvironment(context, { suffix, ...environmentOptions });
    mutateEnvironment?.(environment);
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.equal(result.report.recoveryCode, "unsupported_target", suffix);
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});
