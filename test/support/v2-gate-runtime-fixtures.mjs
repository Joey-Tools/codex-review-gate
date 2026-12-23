import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  V2_REQUIRED_CHECK_NAME,
  V2_STICKY_MARKER,
  buildCanonicalV2ReviewRequestBody,
  buildV2GateReport,
  buildV2StickyCommentBody,
  runV2GateCli,
} from "../../packages/action/src/v2/gate-runtime.mjs";

export const OWNER = "owner";
export const REPO = "repo";
export const REPOSITORY = `${OWNER}/${REPO}`;
export const PR = 17;
export const REPO_ID = 424_242;
export const HEAD = "a".repeat(40);
export const NEXT_HEAD = "d".repeat(40);
export const BASE = "b".repeat(40);
export const TEST_MERGE = "e".repeat(40);
export const OLD_HEAD = "c".repeat(40);
export const CODEX_BOT = { login: "chatgpt-codex-connector[bot]", type: "Bot" };
export const ACTIONS_BOT = { login: "github-actions[bot]", type: "Bot" };
export const DEPENDABOT = { id: 49_699_333, login: "dependabot[bot]", type: "Bot" };
export const HUMAN = { login: "joey", type: "User" };
export const READER = { login: "reader", type: "User" };
export const CODEX_APP = { slug: "chatgpt-codex-connector" };
export const CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER =
  "<!-- codex-pull-request-review-summary -->";
export const CODEX_REVIEW_RECEIPT_ENVELOPE_V1 = "<!-- codex-review-receipt:v1 -->";
export const CODEX_BOT_DATABASE_ID = 90_510;
export const HUMAN_DATABASE_ID = 90_511;
export const REVIEW_REQUEST_USER = {
  id: 90_512,
  login: "review-request-user",
  type: "User",
};
// Synthetic token fixtures from joey-private-v3: access-a and access-b.
export const REVIEW_REQUEST_TOKEN_FIXTURES = Object.freeze({
  accessA: "codex_synth_v1_access_a",
  accessB: "codex_synth_v1_access_b",
});
export const V2_RUNTIME_PATH = fileURLToPath(
  new URL("../../packages/action/src/v2/gate-runtime.mjs", import.meta.url),
);


export function snapshot(fingerprint) {
  return { selfConsistent: true, headSha: HEAD, fingerprint };
}

export function canonicalRequestBody(headSha = HEAD, overrides = {}) {
  return buildCanonicalV2ReviewRequestBody({
    repositoryId: REPO_ID,
    prNumber: PR,
    headSha,
    baseSha: BASE,
    baseRef: "main",
    baseRepositoryId: REPO_ID,
    runId: "123",
    ...overrides,
  });
}

export function workflowRequest(overrides = {}) {
  return {
    id: 101,
    body: canonicalRequestBody(),
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:00:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-101`,
    user: ACTIONS_BOT,
    app: null,
    performed_via_github_app: null,
    ...overrides,
  };
}

export function ordinaryRequest(overrides = {}) {
  return {
    id: 101,
    body: "@codex review",
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:00:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-101`,
    user: HUMAN,
    app: null,
    performed_via_github_app: null,
    ...overrides,
  };
}

export function cleanIssueComment(commitRef = HEAD, overrides = {}) {
  return {
    id: 201,
    body: [
      "Codex Review: Didn't find any major issues.",
      "",
      `**Reviewed commit:** \`${commitRef}\``,
    ].join("\n"),
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-201`,
    user: CODEX_BOT,
    performed_via_github_app: CODEX_APP,
    ...overrides,
  };
}

export function officialCodexAboutFooter({ includeCallToAction = true } = {}) {
  return [
    "<details> <summary>ℹ️ About Codex in GitHub</summary>",
    "<br/>",
    "[Your team has set up Codex to review pull requests in this repo](https://chatgpt.com/codex/cloud/settings/general). Reviews are triggered when you",
    "- Open a pull request for review",
    "- Mark a draft as ready",
    '- Comment "@codex review".',
    "If Codex has suggestions, it will comment; otherwise it will react with 👍.",
    ...(includeCallToAction
      ? ['Codex can also answer questions or update the PR. Try commenting "@codex address that feedback".']
      : ["", ""]),
    "</details>",
  ];
}

export function nativeReviewCompletionComment({ review = {}, ...overrides } = {}) {
  const state = { code_review: {
    commit_sha: HEAD, status: "completed",
    has_any_findings: false, has_unresolved_findings: false, ...review,
  }, security_review: { commit_sha: null, status: null,
    has_any_findings: null, has_unresolved_findings: null } };
  return officialReviewSummaryComment({
    body: `${CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER}\n<!-- codex-review-state:v1 ${JSON.stringify(state)} -->\nCompleted`,
    user: { ...CODEX_BOT, id: CODEX_BOT_DATABASE_ID, node_id: "BOT_official_codex" },
    ...overrides,
  });
}

export function officialReviewSummaryComment({
  id = 290,
  status = "Completed",
  reviewedSha = HEAD,
  body = [
    CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER,
    "## Codex Pull Request Review Summary",
    "",
    "| Review | Status | Reviewed commit |",
    "| --- | --- | --- |",
    `| 1 | ${status} | ${reviewedSha ? `\`${reviewedSha}\`` : ""} |`,
    "",
    `Footer: ${status}${reviewedSha ? ` for \`${reviewedSha}\`` : ""}.`,
  ].join("\n"),
  created_at = "2026-08-25T08:00:30Z",
  updated_at = created_at,
  ...overrides
} = {}) {
  return {
    id,
    body,
    created_at,
    updated_at,
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-${id}`,
    user: CODEX_BOT,
    app: CODEX_APP,
    performed_via_github_app: CODEX_APP,
    ...overrides,
  };
}

export function recoveryRequest(overrides = {}) {
  return ordinaryRequest({
    id: 301,
    created_at: "2026-08-25T08:11:00Z",
    updated_at: "2026-08-25T08:11:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-301`,
    ...overrides,
  });
}

export function recoveryClean(overrides = {}) {
  return cleanIssueComment(HEAD, {
    id: 401,
    created_at: "2026-08-25T08:12:00Z",
    updated_at: "2026-08-25T08:12:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-401`,
    ...overrides,
  });
}

export function recoveryEvidence({ request = recoveryRequest(), clean = recoveryClean() } = {}) {
  return [ordinaryRequest(), cleanIssueComment(HEAD), request, clean];
}

export function opaqueProviderIssueComment(overrides = {}) {
  return {
    id: 200,
    body: "Codex has started reviewing this pull request.",
    created_at: "2026-08-25T07:59:00Z",
    updated_at: "2026-08-25T07:59:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-200`,
    user: CODEX_BOT,
    performed_via_github_app: CODEX_APP,
    ...overrides,
  };
}

export function findingIssueComment(headSha = HEAD, overrides = {}) {
  return {
    id: 202,
    body: [
      "### 💡 Codex Review",
      "",
      `https://github.com/${REPOSITORY}/blob/${headSha}/src/finding.mjs#L1`,
    ].join("\n"),
    created_at: "2026-08-25T08:05:00Z",
    updated_at: "2026-08-25T08:05:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-202`,
    user: CODEX_BOT,
    performed_via_github_app: CODEX_APP,
    ...overrides,
  };
}

export function findingReview(headSha = HEAD, overrides = {}) {
  return {
    id: 401,
    state: "COMMENTED",
    body: [
      "### 💡 Codex Review",
      "",
      `https://github.com/${REPOSITORY}/blob/${headSha}/src/finding.mjs#L1`,
    ].join("\n"),
    commit_id: headSha,
    submitted_at: "2026-08-25T08:05:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#pullrequestreview-401`,
    user: CODEX_BOT,
    app: null,
    performed_via_github_app: null,
    ...overrides,
  };
}

export function approvedReview(commitRef = HEAD, overrides = {}) {
  return {
    id: 402,
    state: "APPROVED",
    body: `Coverage: \`${commitRef}\`.\n\nNo findings.`,
    commit_id: HEAD,
    submitted_at: "2026-08-25T08:05:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#pullrequestreview-402`,
    user: CODEX_BOT,
    app: null,
    performed_via_github_app: null,
    ...overrides,
  };
}

export function inlineParentReview(commitRef = HEAD, overrides = {}) {
  return {
    id: 403,
    state: "COMMENTED",
    body: [
      "### 💡 Codex Review",
      "",
      "Here are some automated review suggestions for this pull request.",
      "",
      `**Reviewed commit:** \`${commitRef.slice(0, 10)}\``,
      "",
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
    ].join("\n"),
    commit_id: commitRef,
    submitted_at: "2026-08-25T08:05:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#pullrequestreview-403`,
    user: CODEX_BOT,
    app: CODEX_APP,
    performed_via_github_app: CODEX_APP,
    ...overrides,
  };
}

export function receiptWrappedInlineParentReview(commitRef = HEAD, overrides = {}) {
  const review = inlineParentReview(commitRef, overrides);
  return {
    ...review,
    body: `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${review.body}`,
  };
}

export function historicalNativeParentReviewWithoutBodySha(commitRef = HEAD, overrides = {}) {
  const review = inlineParentReview(commitRef, overrides);
  return {
    ...review,
    body: [
      CODEX_REVIEW_RECEIPT_ENVELOPE_V1,
      "",
      "",
      "### 💡 Codex Review",
      "",
      "Here are some automated review suggestions for this pull request.",
      "",
      ...officialCodexAboutFooter().slice(0, 7),
      "",
      "",
      "",
      'Codex can also answer questions or update the PR. Try commenting "@codex address that feedback".',
      "            ",
      "</details>",
    ].join("\n"),
  };
}

export function pr215InlineParentReview(commitRef = HEAD, overrides = {}) {
  const review = inlineParentReview(commitRef, overrides);
  return {
    ...review,
    body: review.body
      .replace(
        "Codex has been enabled to automatically review pull requests in this repo. Reviews are triggered when you",
        "[Your team has set up Codex to review pull requests in this repo](https://chatgpt.com/codex/cloud/settings/general). Reviews are triggered when you",
      )
      .replace(
        'When you [sign up for Codex through ChatGPT](https://openai.com/codex), Codex can also answer questions or update the PR, like "@codex address that feedback".',
        'Codex can also answer questions or update the PR. Try commenting "@codex address that feedback".',
      ),
  };
}

export function pendingReviewFrom(review, overrides = {}) {
  const pending = {
    ...review,
    ...overrides,
    state: "PENDING",
  };
  delete pending.submitted_at;
  return pending;
}

export function progressIssueComment(overrides = {}) {
  return {
    id: 204,
    body: "Codex Review in progress",
    created_at: "2026-08-25T08:16:00Z",
    updated_at: "2026-08-25T08:16:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-204`,
    user: CODEX_BOT,
    performed_via_github_app: CODEX_APP,
    ...overrides,
  };
}

export function reaction(overrides = {}) {
  return {
    id: 501,
    content: "+1",
    created_at: "2026-08-25T08:01:00Z",
    user: CODEX_BOT,
    ...overrides,
  };
}

export function genericComment(id) {
  return {
    id,
    body: `Ordinary discussion ${id}`,
    created_at: "2026-08-25T07:00:00Z",
    updated_at: "2026-08-25T07:00:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-${id}`,
    user: HUMAN,
    app: null,
    performed_via_github_app: null,
  };
}

export function stickyComment(overrides = {}) {
  return {
    id: 301,
    body: `Old diagnostic\n\n<!-- ${V2_STICKY_MARKER} -->\n<!-- {} -->`,
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:00:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-301`,
    user: ACTIONS_BOT,
    app: null,
    performed_via_github_app: null,
    ...overrides,
  };
}

export function canonicalStickyComment({
  stickyHeadSha = BASE,
  stickyReport = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason: "Historical gate diagnostic",
    recoveryCode: "wait_provider",
  }),
  ...overrides
} = {}) {
  return stickyComment({
    body: buildV2StickyCommentBody(stickyReport, {
      prNumber: PR,
      headSha: stickyHeadSha,
    }),
    ...overrides,
  });
}

export function issueCommentEvent(action, comment, overrides = {}) {
  return {
    action,
    issue: {
      number: PR,
      pull_request: { url: `https://api.github.com/repos/${REPOSITORY}/pulls/${PR}` },
    },
    comment,
    sender: CODEX_BOT,
    repository: { full_name: REPOSITORY, default_branch: "main" },
    ...overrides,
  };
}

export function nativeStack({
  number = 1,
  size = 3,
  position = 2,
  base = { ref: "main", sha: BASE },
  ...extra
} = {}) {
  return { number, size, position, base: { ...base }, ...extra };
}

export function pullRequestEvent(action = "synchronize", overrides = {}) {
  return {
    action,
    number: PR,
    pull_request: {
      number: PR,
      updated_at: "2026-08-25T08:05:00Z",
      merge_commit_sha: TEST_MERGE,
      head: {
        sha: HEAD,
        ref: "feature",
        repo: { id: REPO_ID, full_name: REPOSITORY },
      },
      base: {
        sha: BASE,
        ref: "main",
        repo: { id: REPO_ID, full_name: REPOSITORY },
      },
    },
    sender: HUMAN,
    repository: {
      id: REPO_ID,
      full_name: REPOSITORY,
      default_branch: "main",
    },
    ...overrides,
  };
}

export function verifierRun(overrides = {}) {
  return {
    id: 7001,
    workflow_id: 6001,
    run_number: 41,
    run_attempt: 1,
    event: "pull_request",
    path: ".github/workflows/codex-review-gate.yml",
    display_title: `codex-review-gate-verifier/${PR}/${TEST_MERGE}`,
    head_sha: HEAD,
    head_branch: "feature",
    status: "completed",
    conclusion: "failure",
    html_url: `https://github.com/${REPOSITORY}/actions/runs/7001`,
    repository: { id: REPO_ID, full_name: REPOSITORY },
    head_repository: { id: REPO_ID, full_name: REPOSITORY },
    pull_requests: [{
      number: PR,
      head: { sha: HEAD, repo: {
        id: REPO_ID,
        name: REPO,
        url: `https://api.github.com/repos/${REPOSITORY}`,
      } },
      base: {
        sha: BASE,
        ref: "main",
        repo: {
          id: REPO_ID,
          name: REPO,
          url: `https://api.github.com/repos/${REPOSITORY}`,
        },
      },
    }],
    ...overrides,
  };
}

export function verifierSelfRun(overrides = {}) {
  return verifierRun({
    id: 123,
    run_number: 40,
    status: "in_progress",
    conclusion: null,
    created_at: "2026-08-25T07:59:00Z",
    html_url: `https://github.com/${REPOSITORY}/actions/runs/123`,
    ...overrides,
  });
}

export function verifierJob({ runId = 7001, runAttempt = 2, status = "queued", ...overrides } = {}) {
  return {
    id: 8001,
    run_id: runId,
    run_attempt: runAttempt,
    name: V2_REQUIRED_CHECK_NAME,
    head_sha: HEAD,
    status,
    conclusion: null,
    check_run_url: `https://api.github.com/repos/${REPOSITORY}/check-runs/9001`,
    ...overrides,
  };
}

export function verifierCheckRun({
  status = "queued",
  conclusion = null,
  completed_at = null,
  ...overrides
} = {}) {
  return {
    id: 9001,
    name: V2_REQUIRED_CHECK_NAME,
    head_sha: HEAD,
    status,
    conclusion,
    completed_at,
    app: { id: 15_368, slug: "github-actions" },
    ...overrides,
  };
}

export function runtimeEnvironment(context, {
  suffix = "default",
  operation = "reconcile",
  eventName = operation === "begin-review" ? "workflow_dispatch" : "pull_request",
  prNumber = PR,
  requestReview = eventName === "workflow_dispatch" || eventName === "workflow_run"
    ? "true"
    : "false",
  requestCommentId = "",
  limitsProfile = "default",
  expectedHeadSha = HEAD,
  event = null,
  serverUrl = "https://github.com",
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), `codex-review-gate-v2-${suffix}-`));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const environment = {
    GITHUB_TOKEN: "test-token",
    ...(eventName === "workflow_run" && operation === "begin-review"
      ? { CODEX_REVIEW_GATE_AUTO_REQUEST: "true" }
      : {}),
    GITHUB_REPOSITORY: REPOSITORY,
    PR_NUMBER: String(prNumber),
    EXPECTED_HEAD_SHA: expectedHeadSha,
    OPERATION_INPUT: operation,
    REQUEST_COMMENT_ID: requestCommentId,
    REQUEST_REVIEW_INPUT: requestReview,
    LIMITS_PROFILE: limitsProfile,
    GITHUB_API_URL: serverUrl === "https://github.com"
      ? "https://api.github.com"
      : `${serverUrl}/api/v3`,
    GITHUB_SERVER_URL: serverUrl,
    GITHUB_RUN_ID: "123",
    GITHUB_SHA: eventName === "pull_request" ? TEST_MERGE : BASE,
    GITHUB_REF: eventName === "pull_request"
      ? `refs/pull/${PR}/merge`
      : "refs/heads/main",
    GITHUB_REF_TYPE: "branch",
    GITHUB_REF_NAME: "main",
    RUNNER_OS: "Linux",
    RUNNER_ENVIRONMENT: "github-hosted",
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: join(directory, "event.json"),
    GITHUB_OUTPUT: join(directory, "output"),
    GITHUB_STEP_SUMMARY: join(directory, "summary"),
  };
  writeFileSync(
    environment.GITHUB_EVENT_PATH,
    `${JSON.stringify(event || (eventName === "pull_request"
      ? pullRequestEvent()
      : eventName === "workflow_run"
        ? workflowRunEvent()
      : workflowDispatchEvent({
          operation,
          expectedHeadSha,
          requestCommentId,
          requestReview: String(requestReview).toLowerCase() !== "false",
        })))}\n`,
    "utf8",
  );
  return environment;
}

export function workflowRunEvent(run = verifierRun(), overrides = {}) {
  return {
    action: "completed",
    repository: { id: REPO_ID, full_name: REPOSITORY, default_branch: "main" },
    workflow_run: structuredClone(run),
    ...overrides,
  };
}

export function workflowDispatchEvent({
  operation = "reconcile",
  expectedHeadSha = HEAD,
  requestCommentId = "",
  requestReview = true,
} = {}) {
  return {
    ref: "refs/heads/main",
    repository: { full_name: REPOSITORY, default_branch: "main" },
    inputs: {
      operation,
      pr_number: String(PR),
      expected_head_sha: expectedHeadSha,
      request_comment_id: requestCommentId,
      request_review: requestReview,
    },
  };
}

export function completionRuntimeFixture({
  runAttempt = 2,
  runConclusion = "success",
  checkStatus = "completed",
  checkConclusion = runConclusion,
  jobCount = 1,
  pullRequests = [],
  issueComments = [],
  repositoryOverrides = {},
  pullRequestSequence = null,
  currentRunOverrides = {},
  attemptOverrides = {},
  eventRunOverrides = {},
} = {}) {
  const completedAt = "2026-10-04T10:15:30Z";
  const sourceRun = verifierRun({
    run_attempt: runAttempt,
    status: "completed",
    conclusion: runConclusion,
    updated_at: completedAt,
    pull_requests: structuredClone(pullRequests),
  });
  const currentRun = { ...sourceRun, ...currentRunOverrides };
  const attemptRun = { ...sourceRun, ...attemptOverrides };
  const github = createGitHubMock({
    issueComments,
    repositoryOverrides,
    pullRequestSequence,
    verifierRuns: [currentRun],
    verifierRunAttempts: [attemptRun],
    verifierAttemptStatus: checkStatus,
    requestInterceptor: ({ method, path }) => {
      if (
        method === "GET" &&
        path === `/repos/${REPOSITORY}/commits/${TEST_MERGE}`
      ) {
        return jsonResponse({
          sha: TEST_MERGE,
          parents: [{ sha: BASE }, { sha: HEAD }],
        });
      }
      if (
        method === "GET" &&
        path === `/repos/${REPOSITORY}/actions/runs/7001/attempts/${runAttempt}/jobs`
      ) {
        const jobs = Array.from({ length: jobCount }, (_, index) => verifierJob({
          id: 8_001 + index,
          runId: 7_001,
          runAttempt,
          status: checkStatus,
          conclusion: checkConclusion,
          check_run_url:
            `https://api.github.com/repos/${REPOSITORY}/check-runs/${9_001 + index}`,
        }));
        return jsonResponse({ total_count: jobs.length, jobs });
      }
      const check = /^\/repos\/owner\/repo\/check-runs\/(\d+)$/u.exec(path);
      if (method === "GET" && check) {
        return jsonResponse(verifierCheckRun({
          id: Number(check[1]),
          status: checkStatus,
          conclusion: checkConclusion,
          completed_at: checkStatus === "completed" ? completedAt : null,
        }));
      }
      return undefined;
    },
  });
  return {
    github,
    event: workflowRunEvent({ ...sourceRun, ...eventRunOverrides }),
    completedAt,
    sourceRun,
  };
}

export async function runGate(environment, github, {
  stabilityIntervalMs = 1,
  stabilityWindowMs = 4,
} = {}) {
  let clock = 0;
  const sleeps = [];
  const result = await runV2GateCli({
    environment,
    fetchImpl: github.fetch,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      clock += milliseconds;
    },
    now: () => clock,
    stabilityIntervalMs,
    stabilityWindowMs,
  });
  return { result, sleeps };
}

export function requestReactionGraphQlCalls(github) {
  return github.calls.filter(({ method, path, body }) =>
    method === "POST" &&
    path === "/graphql" &&
    body?.query?.includes("CodexReviewGateRequestReactions")
  );
}

export function hasRequestReactionGraphQlCall(github, commentId, nodeId = `IC_test_${commentId}`) {
  return requestReactionGraphQlCalls(github).some(({ body }) =>
    Object.entries(body.variables || {}).some(([name, value]) =>
      /^nodeId\d+$/u.test(name) && value === nodeId
    )
  );
}

export function hasRequestReactionRestRead(github, commentId) {
  return github.calls.some(({ method, path }) =>
    method === "GET" &&
    path === `/repos/${REPOSITORY}/issues/comments/${commentId}/reactions`
  );
}

export function readOutputs(path) {
  return Object.fromEntries(
    readFileSync(path, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

export function createGitHubMock({
  issueComments = [],
  issueCommentSnapshots = null,
  reviews = [],
  reviewSnapshots = null,
  reactionsByCommentId = new Map(),
  reactionSnapshotsByCommentId = new Map(),
  reactionGraphQlPageSize = 100,
  reactionGraphQlResponseMutator = null,
  nativeCompletionResponseMutator = null,
  officialReactionAccount = null,
  authenticatedUser = null,
  pullRequestOverrides = {},
  pullRequestSequence = null,
  repositoryOverrides = {},
  repositorySequence = null,
  baseEpoch = null,
  baseEpochSequence = null,
  baseEpochResponseMutator = null,
  deletedCommentEvents = [],
  deletedCommentEventSnapshots = null,
  deletedCommentResponseMutator = null,
  deletedCommentPageSize = 100,
  reviewThreads = [],
  reviewThreadSnapshots = null,
  reviewThreadResponseMutator = null,
  reviewThreadPageSize = 100,
  permissionByLogin = new Map([[HUMAN.login, "write"]]),
  permissionMissingLogins = new Set(),
  commitResolution = null,
  commentRefetchMutator = null,
  reviewRefetchMutator = null,
  postUnknownAfterCreate = false,
  postUnknownReread = "visible",
  postUnknownConcurrentComments = [],
  createdCommentOverrides = {},
  verifierRuns = [verifierRun()],
  verifierRunAttempts = [verifierRun()],
  selfVerifierRun = verifierSelfRun(),
  verifierAttemptStatus = "queued",
  verifierRerunAdvances = true,
  verifierRerunAttemptDelta = 1,
  verifierRerunStatus = 201,
  requestInterceptor = null,
} = {}) {
  const comments = issueComments.map(testIssueCommentWithNodeId);
  const commentSnapshots = issueCommentSnapshots?.map((snapshotComments) =>
    snapshotComments.map(testIssueCommentWithNodeId)) || null;
  const reviewList = reviews.map((value) => structuredClone(value));
  const reviewSnapshotList = reviewSnapshots?.map((snapshotReviews) =>
    snapshotReviews.map((value) => structuredClone(value))) || null;
  const deletedComments = deletedCommentEvents.map((value) => structuredClone(value));
  const deletedCommentSnapshots = deletedCommentEventSnapshots?.map((snapshotEvents) =>
    snapshotEvents.map((value) => structuredClone(value))) || null;
  const reviewThreadList = reviewThreads.map((value) => structuredClone(value));
  const reviewThreadSnapshotList = reviewThreadSnapshots?.map((snapshotThreads) =>
    snapshotThreads.map((value) => structuredClone(value))) || null;
  const calls = [];
  const authCalls = [];
  const statusWrites = [];
  const requestBodies = [];
  const stickyCreates = [];
  const stickyPatches = [];
  const rerunRequests = [];
  let nextCommentId = 10_000;
  let commentSnapshotIndex = 0;
  let reviewSnapshotIndex = 0;
  let pullRequestIndex = 0;
  let repositoryIndex = 0;
  let baseEpochIndex = 0;
  let deletedCommentSnapshotIndex = 0;
  let reviewThreadSnapshotIndex = 0;
  const reactionSnapshotIndexes = new Map();
  let activeComments = comments;
  let activeReviews = reviewList;
  let unknownPostUsed = false;
  let unknownPostCommentId = "";
  let rerunRequested = false;

  function currentComments() {
    if (!commentSnapshots) return comments;
    return commentSnapshots[Math.min(commentSnapshotIndex, commentSnapshots.length - 1)] || [];
  }

  function currentReviews() {
    if (!reviewSnapshotList) return reviewList;
    return reviewSnapshotList[Math.min(reviewSnapshotIndex, reviewSnapshotList.length - 1)] || [];
  }

  function currentDeletedCommentEvents() {
    if (!deletedCommentSnapshots) return deletedComments;
    return deletedCommentSnapshots[
      Math.min(deletedCommentSnapshotIndex, deletedCommentSnapshots.length - 1)
    ] || [];
  }

  function currentReviewThreads() {
    if (!reviewThreadSnapshotList) return reviewThreadList;
    return reviewThreadSnapshotList[
      Math.min(reviewThreadSnapshotIndex, reviewThreadSnapshotList.length - 1)
    ] || [];
  }

  function pullRequest() {
    const sequence = pullRequestSequence?.[
      Math.min(pullRequestIndex, pullRequestSequence.length - 1)
    ] || {};
    pullRequestIndex += 1;
    const headOverride = { ...(pullRequestOverrides.head || {}), ...(sequence.head || {}) };
    const baseOverride = { ...(pullRequestOverrides.base || {}), ...(sequence.base || {}) };
    const value = {
      number: PR,
      merge_commit_sha: TEST_MERGE,
      state: "open",
      draft: false,
      merged: false,
      merged_at: null,
      comments: currentComments().length,
      commits: 1,
      user: { ...HUMAN },
      head: {
        sha: HEAD,
        ref: "feature",
        repo: { id: REPO_ID, full_name: REPOSITORY },
        user: { ...HUMAN },
      },
      base: {
        sha: BASE,
        ref: "main",
        repo: { id: REPO_ID, full_name: REPOSITORY },
      },
      ...pullRequestOverrides,
      ...sequence,
    };
    value.head = {
      sha: HEAD,
      ref: "feature",
      user: { ...HUMAN, ...(pullRequestOverrides.head?.user || {}), ...(sequence.head?.user || {}) },
      ...headOverride,
      repo: {
        id: REPO_ID,
        full_name: REPOSITORY,
        ...(pullRequestOverrides.head?.repo || {}),
        ...(sequence.head?.repo || {}),
      },
    };
    value.base = {
      sha: BASE,
      ref: "main",
      ...baseOverride,
      repo: {
        id: REPO_ID,
        full_name: REPOSITORY,
        ...(pullRequestOverrides.base?.repo || {}),
        ...(sequence.base?.repo || {}),
      },
    };
    value.user = {
      ...HUMAN,
      ...(pullRequestOverrides.user || {}),
      ...(sequence.user || {}),
    };
    return value;
  }

  function repository() {
    const sequence = repositorySequence?.[
      Math.min(repositoryIndex, repositorySequence.length - 1)
    ] || {};
    repositoryIndex += 1;
    return {
      id: REPO_ID,
      full_name: REPOSITORY,
      fork: false,
      default_branch: "main",
      ...repositoryOverrides,
      ...sequence,
    };
  }

  const fetch = async (rawUrl, options = {}) => {
    const url = new URL(rawUrl);
    const path = url.pathname.replace(/^\/api\/v3(?=\/repos\/)/u, "");
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ method, path, search: url.search, body });
    authCalls.push({
      method,
      path,
      authorization: options.headers?.Authorization || "",
    });
    if (typeof requestInterceptor === "function") {
      const intercepted = await requestInterceptor({
        method,
        path,
        body,
        url,
        calls: [...calls],
      });
      if (intercepted !== undefined) return intercepted;
    }

    if (method === "GET" && path === "/user") {
      return authenticatedUser
        ? jsonResponse(authenticatedUser)
        : jsonResponse({ message: "unexpected authenticated-user lookup" }, 401);
    }
    if (
      method === "GET" &&
      path === `/users/${encodeURIComponent(CODEX_BOT.login)}`
    ) {
      return jsonResponse(officialReactionAccount || {
        id: CODEX_BOT_DATABASE_ID,
        login: CODEX_BOT.login,
        type: "Bot",
      });
    }
    if (method === "GET" && path === `/repos/${REPOSITORY}`) {
      return jsonResponse(repository());
    }
    if (method === "GET" && path === `/repos/${REPOSITORY}/pulls/${PR}`) {
      return jsonResponse(pullRequest());
    }
    if (
      method === "GET" &&
      path === `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml`
    ) {
      return jsonResponse({
        id: 6001,
        name: "Codex Review Gate Verifier",
        path: ".github/workflows/codex-review-gate.yml",
      });
    }
    if (
      method === "GET" &&
      path === `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`
    ) {
      return jsonResponse({
        total_count: verifierRuns.length,
        workflow_runs: verifierRuns.map((run) => ({
          ...structuredClone(run),
          run_attempt: rerunRequested && verifierRerunAdvances
            ? run.run_attempt + verifierRerunAttemptDelta
            : run.run_attempt,
          status: rerunRequested && verifierRerunAdvances
            ? verifierAttemptStatus
            : run.status,
          conclusion: rerunRequested && verifierRerunAdvances
            ? null
            : run.conclusion,
        })),
      });
    }
    const exactAttempt = /^\/repos\/owner\/repo\/actions\/runs\/(\d+)\/attempts\/(\d+)$/u.exec(path);
    if (method === "GET" && exactAttempt) {
      const attempt = Number(exactAttempt[2]);
      const run = verifierRunAttempts.find((value) =>
        String(value.id) === exactAttempt[1] && value.run_attempt === attempt
      );
      if (!run) return jsonResponse({ message: "not found" }, 404);
      return jsonResponse(structuredClone(run));
    }
    const exactRun = /^\/repos\/owner\/repo\/actions\/runs\/(\d+)$/u.exec(path);
    if (method === "GET" && exactRun) {
      const run = String(selfVerifierRun?.id) === exactRun[1]
        ? selfVerifierRun
        : verifierRuns.find((value) => String(value.id) === exactRun[1]);
      if (!run) return jsonResponse({ message: "not found" }, 404);
      return jsonResponse({
        ...structuredClone(run),
        run_attempt: rerunRequested && verifierRerunAdvances
          ? run.run_attempt + verifierRerunAttemptDelta
          : run.run_attempt,
        status: rerunRequested && verifierRerunAdvances
          ? verifierAttemptStatus
          : run.status,
        conclusion: rerunRequested && verifierRerunAdvances
          ? (verifierAttemptStatus === "completed" ? run.conclusion : null)
          : run.conclusion,
      });
    }
    const rerun = /^\/repos\/owner\/repo\/actions\/runs\/(\d+)\/rerun$/u.exec(path);
    if (method === "POST" && rerun) {
      rerunRequests.push(rerun[1]);
      rerunRequested = true;
      return verifierRerunStatus === 201
        ? new Response(null, { status: 201 })
        : jsonResponse({ message: "synthetic rerun failure" }, verifierRerunStatus);
    }
    const attemptJobs =
      /^\/repos\/owner\/repo\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/u.exec(path);
    if (method === "GET" && attemptJobs) {
      const run = verifierRuns.find((value) => String(value.id) === attemptJobs[1]);
      if (!run) return jsonResponse({ message: "not found" }, 404);
      const attempt = Number(attemptJobs[2]);
      const job = verifierJob({
        runId: run.id,
        runAttempt: attempt,
        status: verifierAttemptStatus,
      });
      return jsonResponse({ total_count: 1, jobs: [job] });
    }
    if (method === "GET" && path === `/repos/${REPOSITORY}/check-runs/9001`) {
      return jsonResponse(verifierCheckRun({ status: verifierAttemptStatus }));
    }
    if (
      method === "POST" &&
      path === "/graphql" &&
      body?.query?.includes("CodexReviewGateReviewThreads")
    ) {
      const cursor = body.variables?.cursor ?? null;
      const threads = currentReviewThreads();
      const response = reviewThreadGraphQlResponse(threads, {
        cursor,
        pageSize: reviewThreadPageSize,
      });
      const mutated = typeof reviewThreadResponseMutator === "function"
        ? reviewThreadResponseMutator(response, {
            cursor,
            snapshotIndex: reviewThreadSnapshotIndex,
          })
        : response;
      if (!response.hasNext) reviewThreadSnapshotIndex += 1;
      return jsonResponse(mutated.body || mutated);
    }
    if (
      method === "POST" &&
      path === "/graphql" &&
      body?.query?.includes("CodexReviewGateRequestReactions")
    ) {
      const response = requestReactionGraphQlResponse({
        variables: body.variables || {},
        comments: activeComments,
        reactionsByCommentId,
        reactionSnapshotsByCommentId,
        reactionSnapshotIndexes,
        pageSize: reactionGraphQlPageSize,
      });
      return jsonResponse(
        typeof reactionGraphQlResponseMutator === "function"
          ? reactionGraphQlResponseMutator(response, {
              variables: body.variables || {},
              calls: [...calls],
            })
          : response,
      );
    }
    if (method === "POST" && path === "/graphql" &&
      body?.query?.includes("CodexReviewGateNativeCompletion")) {
      assert.match(body.query, /databaseId:\s*fullDatabaseId/u);
      const comment = activeComments.find((value) => value.node_id === body.variables?.id);
      const actor = { __typename: "Bot", login: "chatgpt-codex-connector",
        id: comment?.user?.node_id };
      const node = comment ? {
        __typename: "IssueComment", id: comment.node_id, databaseId: String(comment.id),
        url: comment.html_url, body: comment.body,
        createdAt: comment.created_at, updatedAt: comment.updated_at,
        lastEditedAt: comment.updated_at, author: actor, editor: actor,
      } : null;
      return jsonResponse({ data: { node: typeof nativeCompletionResponseMutator === "function"
        ? nativeCompletionResponseMutator(node) : node } });
    }
    if (
      method === "POST" &&
      path === "/graphql" &&
      body?.query?.includes("CodexReviewGateDeletedComments")
    ) {
      const cursor = body.variables?.cursor ?? null;
      const events = currentDeletedCommentEvents();
      const includeBaseEpoch = body.variables?.includeBaseEpoch === true;
      const selectedBaseEpoch = includeBaseEpoch
        ? baseEpochSequence
          ? baseEpochSequence[Math.min(baseEpochIndex, baseEpochSequence.length - 1)]
          : baseEpoch
        : null;
      if (includeBaseEpoch) baseEpochIndex += 1;
      const response = deletedCommentGraphQlResponse(events, {
        cursor,
        commentCursor: body.variables?.commentCursor ?? null,
        comments: activeComments,
        includeDeleted: body.variables?.includeDeleted !== false,
        includeComments: body.variables?.includeComments !== false,
        includeBaseEpoch,
        baseEpochEvent: selectedBaseEpoch,
        pageSize: deletedCommentPageSize,
      });
      const baseEpochMutated = includeBaseEpoch &&
          typeof baseEpochResponseMutator === "function"
        ? baseEpochResponseMutator(response.body)
        : response.body;
      const hasCommentHistory = body.variables?.includeDeleted !== false ||
        body.variables?.includeComments !== false;
      const mutated = hasCommentHistory && typeof deletedCommentResponseMutator === "function"
        ? deletedCommentResponseMutator(baseEpochMutated, {
            cursor,
            commentCursor: body.variables?.commentCursor ?? null,
            includeDeleted: body.variables?.includeDeleted !== false,
            includeComments: body.variables?.includeComments !== false,
            snapshotIndex: deletedCommentSnapshotIndex,
          })
        : baseEpochMutated;
      if (hasCommentHistory && !response.hasNext) deletedCommentSnapshotIndex += 1;
      return jsonResponse(mutated);
    }
    if (method === "GET" && path === `/repos/${REPOSITORY}/issues/${PR}/comments`) {
      if (unknownPostUsed && postUnknownReread === "failure") {
        return jsonResponse({ message: "synthetic unknown POST reread failure" }, 500);
      }
      activeComments = currentComments();
      if (unknownPostUsed && postUnknownReread === "hidden") {
        activeComments = activeComments.filter(
          ({ id }) => String(id) !== unknownPostCommentId,
        );
      }
      const response = paginatedResponse(activeComments, url);
      if (!response.hasNext) commentSnapshotIndex += 1;
      return response.response;
    }
    if (method === "GET" && path === `/repos/${REPOSITORY}/pulls/${PR}/reviews`) {
      activeReviews = currentReviews();
      const response = paginatedResponse(activeReviews, url);
      if (!response.hasNext) reviewSnapshotIndex += 1;
      return response.response;
    }

    const exactComment = /^\/repos\/owner\/repo\/issues\/comments\/(\d+)$/u.exec(path);
    if (method === "GET" && exactComment) {
      const original = activeComments.find((value) => String(value.id) === exactComment[1]) ||
        comments.find((value) => String(value.id) === exactComment[1]);
      if (!original) return jsonResponse({ message: "not found" }, 404);
      const value = typeof commentRefetchMutator === "function"
        ? commentRefetchMutator(structuredClone(original))
        : original;
      return jsonResponse(value);
    }

    const exactReview = /^\/repos\/owner\/repo\/pulls\/17\/reviews\/(\d+)$/u.exec(path);
    if (method === "GET" && exactReview) {
      const original = activeReviews.find((value) => String(value.id) === exactReview[1]) ||
        reviewList.find((value) => String(value.id) === exactReview[1]);
      if (!original) return jsonResponse({ message: "not found" }, 404);
      const value = typeof reviewRefetchMutator === "function"
        ? reviewRefetchMutator(structuredClone(original))
        : original;
      return jsonResponse(value);
    }

    const reactions = /^\/repos\/owner\/repo\/issues\/comments\/(\d+)\/reactions$/u.exec(
      path,
    );
    if (method === "GET" && reactions) {
      const snapshots = reactionSnapshotsByCommentId.get(reactions[1]);
      const snapshotIndex = reactionSnapshotIndexes.get(reactions[1]) || 0;
      const values = snapshots
        ? snapshots[Math.min(snapshotIndex, snapshots.length - 1)] || []
        : reactionsByCommentId.get(reactions[1]) || [];
      const response = paginatedResponse(values, url);
      if (snapshots && !response.hasNext) {
        reactionSnapshotIndexes.set(reactions[1], snapshotIndex + 1);
      }
      return response.response;
    }

    const permission = /^\/repos\/owner\/repo\/collaborators\/([^/]+)\/permission$/u.exec(
      path,
    );
    if (method === "GET" && permission) {
      const login = decodeURIComponent(permission[1]);
      if (permissionMissingLogins.has(login)) {
        return jsonResponse({ message: "not found" }, 404);
      }
      return jsonResponse({ permission: permissionByLogin.get(login) || "read" });
    }

    const commit = /^\/repos\/owner\/repo\/commits\/([0-9a-f]{7,40})$/u.exec(path);
    if (method === "GET" && commit) {
      if (typeof commitResolution === "function") {
        const resolved = commitResolution(commit[1]);
        return jsonResponse(
          resolved?.data || { message: resolved?.message || "not found" },
          resolved?.status || (resolved?.data ? 200 : 404),
        );
      }
      return HEAD.startsWith(commit[1])
        ? jsonResponse({ sha: HEAD })
        : jsonResponse({ message: "not found" }, 404);
    }

    if (method === "POST" && path === `/repos/${REPOSITORY}/issues/${PR}/comments`) {
      const created = {
        id: nextCommentId,
        node_id: `IC_test_${nextCommentId}`,
        body: body.body,
        created_at: "2026-08-25T09:00:00Z",
        updated_at: "2026-08-25T09:00:00Z",
        html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-${nextCommentId}`,
        user: ACTIONS_BOT,
        app: null,
        performed_via_github_app: null,
        ...structuredClone(createdCommentOverrides),
      };
      nextCommentId += 1;
      comments.push(created);
      activeComments = comments;
      unknownPostCommentId = String(created.id);
      if (body.body.startsWith("@codex review")) requestBodies.push(body.body);
      if (body.body.includes(`<!-- ${V2_STICKY_MARKER} -->`)) stickyCreates.push(body.body);
      if (postUnknownAfterCreate && !unknownPostUsed && body.body.startsWith("@codex review")) {
        comments.push(...postUnknownConcurrentComments.map(testIssueCommentWithNodeId));
        unknownPostUsed = true;
        return jsonResponse({ message: "synthetic unknown POST" }, 500);
      }
      return jsonResponse(created, 201);
    }

    if (method === "PATCH" && exactComment) {
      const target = comments.find((value) => String(value.id) === exactComment[1]);
      if (!target) return jsonResponse({ message: "not found" }, 404);
      target.body = body.body;
      target.updated_at = "2026-08-25T09:00:00Z";
      stickyPatches.push({ id: exactComment[1], body: body.body });
      return jsonResponse(target);
    }

    return jsonResponse({ message: `unexpected ${method} ${path}` }, 404);
  };

  return {
    fetch,
    calls,
    authCalls,
    statusWrites,
    requestBodies,
    stickyCreates,
    stickyPatches,
    rerunRequests,
  };
}

export function reviewThreadGraphQlResponse(threads, { cursor = null, pageSize = 100 } = {}) {
  const match = cursor === null ? null : /^review-thread:(\d+)$/u.exec(String(cursor));
  const start = match ? Number(match[1]) : 0;
  const size = Math.max(1, Number(pageSize) || 1);
  const nodes = threads.slice(start, start + size).map((thread) => structuredClone(thread));
  const nextOffset = start + nodes.length;
  const hasNextPage = nextOffset < threads.length;
  return {
    body: {
      data: {
        repository: {
          nameWithOwner: REPOSITORY,
          pullRequest: {
            number: PR,
            reviewThreads: {
              totalCount: threads.length,
              nodes,
              pageInfo: {
                hasNextPage,
                endCursor: hasNextPage ? `review-thread:${nextOffset}` : null,
              },
            },
          },
        },
      },
    },
    hasNext: hasNextPage,
  };
}

export function reviewThread(overrides = {}) {
  const url = `https://github.com/${REPOSITORY}/pull/${PR}#discussion_r1`;
  return {
    id: "PRRT_node_1",
    isResolved: true,
    path: "src/example.mjs",
    isOutdated: false,
    comments: { nodes: [{ url, author: { ...HUMAN } }] },
    ...overrides,
  };
}

export function baseEpochGraphQlResponse(event = null) {
  return {
    data: {
      repository: {
        nameWithOwner: REPOSITORY,
        pullRequest: {
          number: PR,
          timelineItems: {
            filteredCount: event === null ? 0 : 1,
            pageCount: event === null ? 0 : 1,
            nodes: event === null ? [] : [structuredClone(event)],
          },
        },
      },
    },
  };
}

export function testIssueCommentWithNodeId(value) {
  const comment = structuredClone(value);
  if (!Object.hasOwn(comment, "node_id")) {
    comment.node_id = `IC_test_${comment.id}`;
  }
  return comment;
}

export function requestReactionGraphQlResponse({
  variables,
  comments,
  reactionsByCommentId,
  reactionSnapshotsByCommentId,
  reactionSnapshotIndexes,
  pageSize = 100,
}) {
  const data = {};
  const indexes = Object.keys(variables)
    .flatMap((key) => /^nodeId(\d+)$/u.exec(key)?.[1] ?? [])
    .map(Number)
    .sort((left, right) => left - right);
  for (const index of indexes) {
    const nodeId = variables[`nodeId${index}`];
    const comment = comments.find((value) => value.node_id === nodeId);
    if (!comment) {
      data[`comment${index}`] = null;
      continue;
    }
    const id = String(comment.id);
    const snapshots = reactionSnapshotsByCommentId.get(id);
    const snapshotIndex = reactionSnapshotIndexes.get(id) || 0;
    const values = snapshots
      ? snapshots[Math.min(snapshotIndex, snapshots.length - 1)] || []
      : reactionsByCommentId.get(id) || [];
    const rawCursor = variables[`reactionCursor${index}`] ?? null;
    const cursorMatch = rawCursor === null
      ? null
      : new RegExp(`^reaction:${id}:(\\d+)$`, "u").exec(String(rawCursor));
    const start = cursorMatch ? Number(cursorMatch[1]) : 0;
    const size = Math.max(1, Number(pageSize) || 1);
    const pageReactions = values.slice(start, start + size);
    const nextOffset = start + pageReactions.length;
    const hasNextPage = nextOffset < values.length;
    data[`comment${index}`] = {
      __typename: "IssueComment",
      id: comment.node_id,
      databaseId: String(comment.id),
      pullRequest: {
        number: PR,
        repository: {
          databaseId: REPO_ID,
          nameWithOwner: REPOSITORY,
        },
      },
      reactions: {
        totalCount: values.length,
        nodes: pageReactions.map(graphQlReactionNode),
        pageInfo: {
          hasNextPage,
          endCursor: hasNextPage ? `reaction:${id}:${nextOffset}` : null,
        },
      },
    };
    if (snapshots && !hasNextPage) {
      reactionSnapshotIndexes.set(id, snapshotIndex + 1);
    }
  }
  return { data };
}

export function graphQlReactionNode(value) {
  const contentByRestValue = {
    "+1": "THUMBS_UP",
    "-1": "THUMBS_DOWN",
    confused: "CONFUSED",
    eyes: "EYES",
    heart: "HEART",
    hooray: "HOORAY",
    laugh: "LAUGH",
    rocket: "ROCKET",
  };
  const official = value.user?.login === CODEX_BOT.login;
  return {
    databaseId: String(value.id),
    content: contentByRestValue[value.content],
    createdAt: value.created_at,
    user: {
      __typename: value.user?.type === "Bot" ? "User" : value.user?.type,
      databaseId: official
        ? CODEX_BOT_DATABASE_ID
        : value.user?.login === HUMAN.login
          ? HUMAN_DATABASE_ID
          : 90_512,
      login: value.user?.login,
    },
  };
}

export function deletedCommentGraphQlResponse(events, {
  cursor = null,
  commentCursor = null,
  comments = [],
  includeDeleted = true,
  includeComments = true,
  includeBaseEpoch = false,
  baseEpochEvent = null,
  pageSize = 100,
} = {}) {
  const match = cursor === null
    ? null
    : /^deleted-comment:(\d+)$/u.exec(String(cursor));
  const start = match ? Number(match[1]) : 0;
  const size = Math.max(1, Number(pageSize) || 1);
  const nodes = events.slice(start, start + size).map((event) => structuredClone(event));
  const nextOffset = start + nodes.length;
  const deletedHasNext = includeDeleted && nextOffset < events.length;
  const commentMatch = commentCursor === null
    ? null
    : /^issue-comment:(\d+)$/u.exec(String(commentCursor));
  const commentStart = commentMatch ? Number(commentMatch[1]) : 0;
  const commentNodes = comments
    .slice(commentStart, commentStart + size)
    .map((comment) => issueCommentEditGraphQlNode(comment));
  const commentNextOffset = commentStart + commentNodes.length;
  const commentsHaveNext = includeComments && commentNextOffset < comments.length;
  const pullRequest = { number: PR };
  if (includeBaseEpoch) {
    pullRequest.baseEpochTimelineItems =
      baseEpochGraphQlResponse(baseEpochEvent)
        .data.repository.pullRequest.timelineItems;
  }
  if (includeDeleted) {
    pullRequest.timelineItems = {
      totalCount: events.length,
      filteredCount: Math.max(0, events.length - start),
      pageCount: nodes.length,
      nodes,
      pageInfo: {
        hasNextPage: deletedHasNext,
        endCursor: deletedHasNext ? `deleted-comment:${nextOffset}` : null,
      },
    };
  }
  if (includeComments) {
    pullRequest.comments = {
      totalCount: comments.length,
      nodes: commentNodes,
      pageInfo: {
        hasNextPage: commentsHaveNext,
        endCursor: commentsHaveNext ? `issue-comment:${commentNextOffset}` : null,
      },
    };
  }
  return {
    body: {
      data: {
        repository: {
          nameWithOwner: REPOSITORY,
          pullRequest,
        },
      },
    },
    hasNext: deletedHasNext || commentsHaveNext,
  };
}

export function issueCommentEditGraphQlNode(comment) {
  const hasExplicitLastEditedAt = Object.hasOwn(comment, "last_edited_at");
  const lastEditedAt = hasExplicitLastEditedAt
    ? comment.last_edited_at
    : comment.created_at === comment.updated_at
      ? null
      : comment.updated_at;
  const updatedAt = comment.graphql_updated_at ||
    (isCanonicalTestTimestamp(lastEditedAt) &&
        Date.parse(lastEditedAt) > Date.parse(comment.updated_at)
      ? lastEditedAt
      : comment.updated_at);
  return {
    databaseId: String(comment.id),
    body: comment.graphql_body ?? comment.body,
    createdAt: comment.created_at,
    updatedAt,
    lastEditedAt,
  };
}

export function isCanonicalTestTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function baseRefChangedEvent(overrides = {}) {
  return {
    __typename: "BaseRefChangedEvent",
    id: "BRE_kwDOExample1",
    createdAt: "2026-08-25T08:05:00Z",
    previousRefName: "release",
    currentRefName: "main",
    actor: { __typename: "User", login: HUMAN.login },
    ...overrides,
  };
}

export function baseRefForcePushedEvent(overrides = {}) {
  return {
    __typename: "BaseRefForcePushedEvent",
    id: "BRFPE_kwDOExample1",
    createdAt: "2026-08-25T08:05:00Z",
    beforeCommit: { oid: "e".repeat(40) },
    afterCommit: { oid: BASE },
    ref: { name: "main" },
    actor: { __typename: "User", login: HUMAN.login },
    ...overrides,
  };
}

export function deletedCommentEvent(overrides = {}) {
  return {
    __typename: "CommentDeletedEvent",
    id: "CDE_kwDOExample1",
    createdAt: "2026-08-25T08:02:00Z",
    actor: { __typename: "User", login: HUMAN.login },
    deletedCommentAuthor: { __typename: "User", login: HUMAN.login },
    ...overrides,
  };
}

export function paginatedResponse(items, url) {
  const perPage = Number(url.searchParams.get("per_page") || "30");
  const page = Number(url.searchParams.get("page") || "1");
  const start = (page - 1) * perPage;
  const values = items.slice(start, start + perPage);
  const hasNext = start + values.length < items.length;
  const headers = {};
  if (hasNext) {
    const next = new URL(url);
    next.searchParams.set("per_page", String(perPage));
    next.searchParams.set("page", String(page + 1));
    headers.link = `<${next.href}>; rel="next"`;
  }
  return { response: jsonResponse(values, 200, headers), hasNext };
}

export function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function failingBodyResponse(message, status = 200) {
  return new Response(new ReadableStream({
    pull(controller) {
      controller.error(new Error(message));
    },
  }), { status });
}
