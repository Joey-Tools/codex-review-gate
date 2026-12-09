import { readFileSync } from "node:fs";

import {
  FULL_SHA,
  GITHUB_ACTIONS_BOT_LOGIN,
  OFFICIAL_CODEX_APP_SLUG,
  OFFICIAL_CODEX_BOT_LOGIN,
  V2_LIMITS_PROFILES,
  V2_REQUEST_MARKER,
  V2_STABILITY_INTERVAL_MS,
  V2_STABILITY_WINDOW_MS,
  canonicalJson,
  canonicalPositiveId,
  escapeRegExp,
  isCanonicalUtcTimestamp,
  isNonNegativeSafeInteger,
  isPlainRecord,
  sha256,
  sleepMilliseconds,
  validateV2StabilityTiming,
} from "./v2-common.mjs";
import {
  V2HeadChangedFailure,
  V2RuntimeFailure,
  V2SnapshotBudget,
  V2StaleFailure,
  monotonicMilliseconds,
} from "./v2-github-client.mjs";
import {
  hasExactProviderIdentity,
  isV2OfficialPullRequestReviewSummary,
} from "./v2-native-completion.mjs";
import {
  buildV2StickyCommentBody,
  isV2StickyCommentBody,
  parseCanonicalV2StickyCommentBody,
} from "./v2-reporting.mjs";

export const V2_REACTION_CONTENTS = new Set([
  "+1",
  "-1",
  "confused",
  "eyes",
  "heart",
  "hooray",
  "laugh",
  "rocket",
]);

export function normalizeV2Operation(raw) {
  const operation = String(raw ?? "").trim() || "reconcile";
  if (
    operation !== "reconcile" &&
    operation !== "begin-review" &&
    operation !== "report-completion"
  ) {
    throw new Error(
      "OPERATION_INPUT must be exactly reconcile, begin-review, or report-completion",
    );
  }
  return operation;
}

export function normalizeV2RequestReview(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "" || value === "true") return true;
  if (value === "false") return false;
  throw new Error("REQUEST_REVIEW_INPUT must be exactly true or false");
}

export function normalizeV2LimitsProfile(raw) {
  const profile = String(raw ?? "").trim() || "default";
  if (!Object.hasOwn(V2_LIMITS_PROFILES, profile)) {
    throw new Error("LIMITS_PROFILE must be exactly default or expanded");
  }
  return profile;
}

export function buildCanonicalV2ReviewRequestBody({
  repositoryId,
  prNumber,
  headSha,
  baseSha,
  baseRef,
  baseRepositoryId,
  runId,
} = {}) {
  const rawHead = String(headSha ?? "");
  const normalizedHead = rawHead.toLowerCase();
  if (!FULL_SHA.test(normalizedHead) || rawHead !== normalizedHead) {
    throw new Error("canonical Codex review request head must be one full lowercase SHA");
  }
  const rawBase = String(baseSha ?? "");
  const normalizedBase = rawBase.toLowerCase();
  if (!FULL_SHA.test(normalizedBase) || rawBase !== normalizedBase) {
    throw new Error("canonical Codex review request base must be one full lowercase SHA");
  }
  const normalizedBaseRef = String(baseRef ?? "");
  if (
    normalizedBaseRef.trim() === "" ||
    normalizedBaseRef !== normalizedBaseRef.trim() ||
    /[\u0000-\u001f\u007f]/u.test(normalizedBaseRef)
  ) {
    throw new Error("canonical Codex review request base ref must be one non-empty ref name");
  }
  const normalizedRepositoryId = canonicalPositiveId(repositoryId);
  const normalizedPrNumber = canonicalPositiveId(prNumber);
  const normalizedBaseRepositoryId = canonicalPositiveId(baseRepositoryId);
  const normalizedRunId = canonicalPositiveId(runId);
  if (
    !normalizedRepositoryId ||
    !normalizedPrNumber ||
    !normalizedBaseRepositoryId ||
    !normalizedRunId
  ) {
    throw new Error(
      "canonical Codex review request requires repository, base-repository, PR, and run ids",
    );
  }
  const binding = canonicalJson({
    version: 2,
    repositoryId: normalizedRepositoryId,
    prNumber: normalizedPrNumber,
    headSha: normalizedHead,
    baseSha: normalizedBase,
    baseRef: normalizedBaseRef,
    baseRepositoryId: normalizedBaseRepositoryId,
    runId: normalizedRunId,
  });
  return `@codex review\n\n<!-- ${V2_REQUEST_MARKER}\n${binding}\n-->`;
}

export function parseCanonicalV2ReviewRequestBody(body) {
  if (typeof body !== "string") return null;
  const match = new RegExp(
    `^@codex review\\n\\n<!-- ${escapeRegExp(V2_REQUEST_MARKER)}\\n([^\\n]+)\\n-->$`,
    "u",
  ).exec(body);
  if (!match) return null;
  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (
    !isPlainRecord(parsed) ||
    Object.keys(parsed).sort().join(",") !==
      "baseRef,baseRepositoryId,baseSha,headSha,prNumber,repositoryId,runId,version" ||
    parsed.version !== 2 ||
    !FULL_SHA.test(String(parsed.headSha ?? "")) ||
    !FULL_SHA.test(String(parsed.baseSha ?? "")) ||
    typeof parsed.baseRef !== "string" ||
    parsed.baseRef.trim() === "" ||
    parsed.baseRef !== parsed.baseRef.trim() ||
    /[\u0000-\u001f\u007f]/u.test(parsed.baseRef) ||
    !canonicalPositiveId(parsed.repositoryId) ||
    !canonicalPositiveId(parsed.prNumber) ||
    !canonicalPositiveId(parsed.baseRepositoryId) ||
    !canonicalPositiveId(parsed.runId)
  ) {
    return null;
  }
  const headSha = String(parsed.headSha).toLowerCase();
  const baseSha = String(parsed.baseSha).toLowerCase();
  const binding = {
    version: 2,
    repositoryId: canonicalPositiveId(parsed.repositoryId),
    prNumber: canonicalPositiveId(parsed.prNumber),
    headSha,
    baseSha,
    baseRef: parsed.baseRef,
    baseRepositoryId: canonicalPositiveId(parsed.baseRepositoryId),
    runId: canonicalPositiveId(parsed.runId),
  };
  return body === buildCanonicalV2ReviewRequestBody(binding)
    ? binding
    : null;
}

export function canonicalV2RequestComments(comments) {
  return (comments ?? []).flatMap((comment) => {
    const binding = parseCanonicalV2ReviewRequestBody(comment?.body);
    if (
      !binding ||
      !canonicalPositiveId(comment?.id) ||
      comment?.user?.login !== "github-actions[bot]" ||
      comment?.user?.type !== "Bot" ||
      hasV2ObservedIssueCommentEdit(comment)
    ) {
      return [];
    }
    return [{ comment, binding }];
  });
}

export function buildV2ReactionCleanArtifacts(requests, reactionsByCommentId) {
  const artifacts = [];
  const errors = [];
  let livenessVetoed = false;
  const canonicalReactionIdCounts = new Map();
  for (const inventory of reactionsByCommentId?.values() ?? []) {
    for (const reaction of inventory) {
      const id = canonicalPositiveId(reaction?.id);
      if (id) canonicalReactionIdCounts.set(id, (canonicalReactionIdCounts.get(id) || 0) + 1);
    }
  }
  const reportedDuplicateReactionIds = new Set();
  for (const { comment, binding } of requests ?? []) {
    const commentId = String(comment.id);
    if (
      !isCanonicalUtcTimestamp(comment.created_at) ||
      !isCanonicalUtcTimestamp(comment.updated_at)
    ) {
      errors.push(`Review request ${commentId} has invalid creation or update time`);
      continue;
    }
    const requestCreatedAt = Date.parse(comment.created_at);
    const requestUpdatedAt = Date.parse(comment.updated_at);
    if (requestUpdatedAt < requestCreatedAt) {
      errors.push(`Review request ${commentId} was updated before it was created`);
      continue;
    }
    const plusOnes = [];
    const eyes = [];
    for (const reaction of reactionsByCommentId?.get(commentId) ?? []) {
      if (reaction?.content !== "+1" && reaction?.content !== "eyes") continue;
      if (reaction?.user?.login !== OFFICIAL_CODEX_BOT_LOGIN) continue;
      if (reaction?.user?.type !== "Bot") {
        errors.push(v2InvalidProviderReactionProvenanceError(reaction));
        continue;
      }
      const reactionId = canonicalPositiveId(reaction.id);
      if (!reactionId) {
        errors.push(
          `Codex ${reaction.content} reaction on request ${commentId} has no canonical positive id`,
        );
        continue;
      }
      if (canonicalReactionIdCounts.get(reactionId) !== 1) {
        if (!reportedDuplicateReactionIds.has(reactionId)) {
          errors.push(
            `Codex ${reaction.content} reaction identity ${reactionId} appears more than once`,
          );
          reportedDuplicateReactionIds.add(reactionId);
        }
        continue;
      }
      if (!isCanonicalUtcTimestamp(reaction.created_at)) {
        errors.push(`Codex ${reaction.content} reaction ${reactionId} has no canonical creation time`);
        continue;
      }
      const reactionTime = Date.parse(reaction.created_at);
      if (reaction.content === "+1" && reactionTime <= requestUpdatedAt) {
        errors.push(
          `Codex +1 reaction ${reactionId} is not strictly after the current request revision ${commentId}`,
        );
        continue;
      }
      if (reactionTime <= requestUpdatedAt) continue;
      (reaction.content === "+1" ? plusOnes : eyes).push({
        reaction,
        id: reactionId,
        createdMs: reactionTime,
      });
    }
    plusOnes.sort(compareV2ReactionSignalsNewestFirst);
    const selected = plusOnes[0] || null;
    if (!selected) continue;
    if (eyes.some((candidate) => candidate.createdMs >= selected.createdMs)) {
      livenessVetoed = true;
      continue;
    }
    const reaction = selected.reaction;
    const reactionId = selected.id;
    const carrier = {
      request: {
        id: commentId,
        body: comment.body,
        createdAt: comment.created_at ?? null,
        updatedAt: comment.updated_at ?? null,
        author: {
          login: comment.user?.login ?? null,
          type: comment.user?.type ?? null,
        },
      },
      reaction: {
        id: reactionId,
        content: reaction.content,
        createdAt: reaction.created_at,
        author: {
          login: reaction.user.login,
          type: reaction.user.type,
        },
      },
    };
    artifacts.push({
      kind: "clean",
      source: "request-reaction",
      id: reactionId,
      requestId: commentId,
      headSha: binding.headSha,
      createdAt: reaction.created_at,
      carrierCreatedAt: comment.created_at ?? null,
      carrierUpdatedAt: reaction.created_at,
      carrierDigest: `sha256:${sha256(canonicalJson(carrier))}`,
    });
  }
  return { artifacts, errors, livenessVetoed };
}

export function fingerprintV2Snapshot(snapshot) {
  return `sha256:${sha256(canonicalJson(snapshot))}`;
}

export async function waitForStableV2Snapshot({
  loadSnapshot,
  sleep = sleepMilliseconds,
  now = monotonicMilliseconds,
  intervalMs = V2_STABILITY_INTERVAL_MS,
  windowMs = V2_STABILITY_WINDOW_MS,
} = {}) {
  if (
    typeof loadSnapshot !== "function" ||
    typeof sleep !== "function" ||
    typeof now !== "function"
  ) {
    throw new TypeError(
      "waitForStableV2Snapshot requires loadSnapshot, sleep, and monotonic clock functions",
    );
  }
  validateV2StabilityTiming(intervalMs, windowMs);

  const comparisons = Math.floor(windowMs / intervalMs);
  const deadlineMs = now() + windowMs;
  let previous = await loadSnapshot();
  let loads = 1;
  if (now() >= deadlineMs) {
    return { kind: "unstable", snapshot: previous, loads };
  }
  for (let comparison = 0; comparison < comparisons; comparison += 1) {
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(intervalMs, remainingMs));
    if (now() >= deadlineMs) break;
    const current = await loadSnapshot();
    loads += 1;
    if (now() >= deadlineMs) {
      previous = current;
      break;
    }
    if (
      previous?.selfConsistent === true &&
      current?.selfConsistent === true &&
      previous.headSha === current.headSha &&
      previous.fingerprint === current.fingerprint
    ) {
      return { kind: "stable", snapshot: current, loads };
    }
    previous = current;
  }
  return { kind: "unstable", snapshot: previous, loads };
}


export async function loadV2Repository(client, config, budget) {
  const { data } = await client.request(
    "GET",
    config.repoPath,
    undefined,
    { budget, safeRead: true },
  );
  budget?.consumeObjects(1, "repository metadata");
  if (
    !isPlainRecord(data) ||
    !Number.isSafeInteger(data.id) ||
    data.id <= 0 ||
    data.full_name !== config.repository ||
    typeof data.fork !== "boolean" ||
    typeof data.default_branch !== "string" ||
    data.default_branch.trim() === ""
  ) {
    throw new V2RuntimeFailure("GitHub repository response was incomplete or inconsistent");
  }
  return data;
}


export function assertV2ExpectedSnapshotScope(pullRequest, config) {
  const headSha = String(pullRequest?.head?.sha || "").toLowerCase();
  if (headSha !== config.expectedHeadSha) {
    throw new V2HeadChangedFailure(
      `Pull-request head changed from ${config.expectedHeadSha} to ${headSha || "unknown"}`,
    );
  }
  if (!isOpenV2PullRequest(pullRequest)) {
    throw new V2StaleFailure("Pull request closed or merged while loading review evidence");
  }
  if (pullRequest.draft) {
    throw new V2RuntimeFailure("Pull request became draft while loading review evidence", {
      gateOutcome: "not_applicable",
      recoveryCode: "unsupported_target",
    });
  }
  const testMergeSha = String(pullRequest?.merge_commit_sha || "").toLowerCase();
  if (!FULL_SHA.test(testMergeSha) || testMergeSha !== config.testMergeSha) {
    throw new V2StaleFailure(
      `Pull-request test-merge commit changed from ${config.testMergeSha || "unknown"} ` +
        `to ${testMergeSha || "unknown"}`,
    );
  }
}


export function hasExactV2PhysicalReviewRequestShape(body) {
  if (typeof body !== "string") return false;
  const withoutClosedComments = body.replace(/<!--[\s\S]*?-->/gu, "");
  const unclosedComment = withoutClosedComments.indexOf("<!--");
  const visible = unclosedComment === -1
    ? withoutClosedComments
    : withoutClosedComments.slice(0, unclosedComment);
  return /^@codex review(?:\s|$)/u.test(visible.trim());
}

export function isExactV2OrdinaryReviewRequestBody(body) {
  return body === "@codex review" ||
    body === "@codex review\n" ||
    body === "@codex review\r\n";
}

export function isV2EditedUnknownRequestBoundary(comment) {
  if (
    !isCanonicalUtcTimestamp(comment?.created_at) ||
    !isCanonicalUtcTimestamp(comment?.updated_at) ||
    !hasV2ObservedIssueCommentEdit(comment) ||
    hasExactV2PhysicalReviewRequestShape(comment?.body) ||
    hasExactProviderIdentity(comment)
  ) {
    return false;
  }
  return (comment.user?.type === "User" || comment.user?.type === "Bot") &&
    typeof comment.user?.login === "string" &&
    comment.user.login.trim() !== "";
}

export function isV2CanonicalActionsSticky(comment, config) {
  const binding = parseCanonicalV2StickyCommentBody(comment?.body);
  return binding?.prNumber === config.prNumber &&
    comment?.user?.login === GITHUB_ACTIONS_BOT_LOGIN &&
    comment?.user?.type === "Bot" &&
    isCanonicalUtcTimestamp(comment?.created_at) &&
    isCanonicalUtcTimestamp(comment?.updated_at);
}

export function isV2ImmutableStickyDiagnostic(comment, config) {
  return isV2CanonicalActionsSticky(comment, config) &&
    !hasV2ObservedIssueCommentEdit(comment);
}

export function hasV2ObservedIssueCommentEdit(comment) {
  return isCanonicalUtcTimestamp(comment?._v2LastEditedAt) ||
    (
      isCanonicalUtcTimestamp(comment?._v2GraphQlUpdatedAt) &&
      isCanonicalUtcTimestamp(comment?.created_at) &&
      Date.parse(comment._v2GraphQlUpdatedAt) > Date.parse(comment.created_at)
    ) ||
    comment?.created_at !== comment?.updated_at;
}

export function v2IssueCommentRevisionAt(comment) {
  const revisions = [
    comment?._v2LastEditedAt,
    comment?._v2GraphQlUpdatedAt,
    comment?.updated_at,
  ].filter(isCanonicalUtcTimestamp);
  return revisions.sort((left, right) => Date.parse(right) - Date.parse(left))[0];
}

export function v2PhysicalOnlyRequestBoundary(comment, reason) {
  return {
    comment,
    binding: null,
    id: String(comment.id),
    revisionMs: Date.parse(v2IssueCommentRevisionAt(comment)),
    headBound: false,
    permission: "physical-only",
    authorized: false,
    physicalOnlyReason: reason,
  };
}


export async function loadV2PullRequest(client, config, budget) {
  const { data } = await client.request(
    "GET",
    `${config.repoPath}/pulls/${config.prNumber}`,
    undefined,
    { budget, safeRead: true },
  );
  budget?.consumeObjects(1, "pull-request metadata");
  if (
    !isPlainRecord(data) ||
    data.number !== config.prNumber ||
    !FULL_SHA.test(String(data.head?.sha || "")) ||
    !FULL_SHA.test(String(data.base?.sha || "")) ||
    !(
      data.merge_commit_sha === null ||
      FULL_SHA.test(String(data.merge_commit_sha || ""))
    ) ||
    !Number.isSafeInteger(data.base?.repo?.id) ||
    data.base.repo.id <= 0 ||
    data.base.repo.full_name !== config.repository ||
    typeof data.base?.ref !== "string" ||
    data.base.ref.trim() === "" ||
    !Number.isSafeInteger(data.head?.repo?.id) ||
    data.head.repo.id <= 0 ||
    typeof data.head.repo.full_name !== "string" ||
    typeof data.head?.ref !== "string" ||
    data.head.ref.trim() === "" ||
    !isPlainRecord(data.head?.user) ||
    typeof data.head.user.type !== "string" ||
    !isPlainRecord(data.user) ||
    typeof data.user.type !== "string" ||
    (data.state !== "open" && data.state !== "closed") ||
    typeof data.draft !== "boolean" ||
    typeof data.merged !== "boolean" ||
    !(data.merged_at === null || isCanonicalUtcTimestamp(data.merged_at)) ||
    data.merged !== (data.merged_at !== null) ||
    (data.state === "open" && data.merged) ||
    !isNonNegativeSafeInteger(data.comments) ||
    !isNonNegativeSafeInteger(data.commits)
  ) {
    throw new V2RuntimeFailure("GitHub pull-request response was incomplete or inconsistent");
  }
  return data;
}

export function requireV2ActorShape(actor, label) {
  if (
    !isPlainRecord(actor) ||
    typeof actor.login !== "string" ||
    actor.login.trim() === "" ||
    typeof actor.type !== "string" ||
    actor.type.trim() === ""
  ) {
    throw new V2RuntimeFailure(`${label} has an incomplete author identity`);
  }
}

export function requireV2OptionalAppShape(value, label) {
  for (const [field, app] of [
    ["app", value.app],
    ["performed_via_github_app", value.performed_via_github_app],
  ]) {
    if (app == null) continue;
    if (!isPlainRecord(app) || typeof app.slug !== "string" || app.slug.trim() === "") {
      throw new V2RuntimeFailure(`${label} has an incomplete ${field} identity`);
    }
  }
}

export function requireV2IssueCommentShape(comment, label) {
  const id = canonicalPositiveId(comment?.id);
  if (
    !isPlainRecord(comment) ||
    !id ||
    typeof comment.body !== "string" ||
    typeof comment.html_url !== "string" ||
    comment.html_url.trim() === "" ||
    !isCanonicalUtcTimestamp(comment.created_at) ||
    !isCanonicalUtcTimestamp(comment.updated_at) ||
    Date.parse(comment.updated_at) < Date.parse(comment.created_at)
  ) {
    throw new V2RuntimeFailure(`${label} has an incomplete or inconsistent comment shape`);
  }
  requireV2ActorShape(comment.user, label);
  requireV2OptionalAppShape(comment, label);
}

export function requireV2ReviewShape(review, label) {
  const reviewStates = new Set([
    "PENDING",
    "COMMENTED",
    "APPROVED",
    "CHANGES_REQUESTED",
    "DISMISSED",
  ]);
  // GitHub's REST API can represent an in-progress review by omitting
  // `submitted_at` rather than returning null. Preserve the existing handling
  // of a present timestamp, but recognize either absent form only for PENDING.
  const submittedAtIsValid =
    review?.submitted_at === null || review?.submitted_at === undefined
      ? review?.state === "PENDING"
      : isCanonicalUtcTimestamp(review?.submitted_at);
  if (
    !isPlainRecord(review) ||
    !canonicalPositiveId(review.id) ||
    !reviewStates.has(review.state) ||
    typeof review.body !== "string" ||
    !FULL_SHA.test(String(review.commit_id || "")) ||
    typeof review.html_url !== "string" ||
    review.html_url.trim() === "" ||
    !submittedAtIsValid
  ) {
    throw new V2RuntimeFailure(`${label} has an incomplete or inconsistent review shape`);
  }
  requireV2ActorShape(review.user, label);
  requireV2OptionalAppShape(review, label);
}

export function requireV2ReactionShape(reactionValue, label) {
  const reactionContents = new Set([
    "+1",
    "-1",
    "laugh",
    "confused",
    "heart",
    "hooray",
    "rocket",
    "eyes",
  ]);
  if (
    !isPlainRecord(reactionValue) ||
    !canonicalPositiveId(reactionValue.id) ||
    !reactionContents.has(reactionValue.content) ||
    !isCanonicalUtcTimestamp(reactionValue.created_at)
  ) {
    throw new V2RuntimeFailure(`${label} has an incomplete or inconsistent reaction shape`);
  }
  requireV2ActorShape(reactionValue.user, label);
}

export function isOpenV2PullRequest(pullRequest) {
  return pullRequest.state === "open" &&
    pullRequest.merged === false &&
    pullRequest.merged_at === null;
}

export async function writeV2StickyBestEffort(client, config, context, report, {
  allowUpdate = false,
  beforeWrite = null,
} = {}) {
  try {
    const budget = new V2SnapshotBudget(config);
    const comments = await client.paginate(
      `${config.repoPath}/issues/${config.prNumber}/comments`,
      {
        budget,
        label: "sticky-comment lookup",
        validate: requireV2IssueCommentShape,
      },
    );
    const stickyCandidates = comments
      .filter((comment) =>
        canonicalPositiveId(comment?.id) && isV2CanonicalActionsSticky(comment, config)
      )
      .sort(compareV2CanonicalIdsAscending);
    const stickyMarkers = comments.filter((comment) =>
      isV2StickyCommentBody(comment?.body)
    );
    if (stickyCandidates.length > 1) {
      console.warn(
        `Found ${stickyCandidates.length} canonical v2 sticky diagnostics; ` +
          "preserving them without mutation",
      );
      return;
    }
    if (stickyCandidates.length === 0 && stickyMarkers.length > 0) {
      console.warn(
        "Found sticky-looking diagnostics without canonical Actions binding; preserving them without mutation",
      );
      return;
    }
    if (stickyCandidates.length === 1 && !allowUpdate) return;
    const body = buildV2StickyCommentBody(report, context);
    if (typeof beforeWrite === "function") await beforeWrite();
    if (stickyCandidates.length === 1) {
      await client.request(
        "PATCH",
        `${config.repoPath}/issues/comments/${stickyCandidates[0].id}`,
        { body },
        { safeRead: false },
      );
    } else {
      await client.request(
        "POST",
        `${config.repoPath}/issues/${config.prNumber}/comments`,
        { body },
        { safeRead: false },
      );
    }
  } catch (error) {
    if (error instanceof V2StaleFailure) throw error;
    console.warn(`best-effort sticky report was not persisted: ${error.message}`);
  }
}

export function normalizedV2FindingCount(artifact) {
  if (Number.isSafeInteger(artifact?.findingCount) && artifact.findingCount > 0) {
    return artifact.findingCount;
  }
  return Array.isArray(artifact?.samples) && artifact.samples.length > 0
    ? artifact.samples.length
    : 1;
}

export function selectLatestV2RequestEpoch(requests) {
  const candidates = [];
  for (const request of requests ?? []) {
    const comment = request?.comment;
    const id = canonicalPositiveId(comment?.id);
    if (
      !id ||
      !isCanonicalUtcTimestamp(comment?.created_at) ||
      !isCanonicalUtcTimestamp(comment?.updated_at) ||
      Date.parse(comment.updated_at) < Date.parse(comment.created_at)
    ) {
      return {
        selected: null,
        error: `Review request ${id || "<unknown>"} has invalid ordering metadata`,
      };
    }
    candidates.push({
      ...request,
      id,
      revisionMs: Date.parse(comment.updated_at),
    });
  }
  candidates.sort(compareV2RequestEpochNewestFirst);
  return { selected: candidates[0] || null, error: null };
}

export function compareV2RequestEpochNewestFirst(left, right) {
  const byRevision = right.revisionMs - left.revisionMs;
  if (byRevision !== 0) return byRevision;
  const leftId = BigInt(left.id);
  const rightId = BigInt(right.id);
  return rightId > leftId ? 1 : rightId < leftId ? -1 : 0;
}

export function compareV2ProviderObjectsById(left, right) {
  const leftId = BigInt(canonicalPositiveId(left?.id));
  const rightId = BigInt(canonicalPositiveId(right?.id));
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

export function compareV2ReactionSignalsNewestFirst(left, right) {
  const byTime = right.createdMs - left.createdMs;
  if (byTime !== 0) return byTime;
  const leftId = BigInt(left.id);
  const rightId = BigInt(right.id);
  return rightId > leftId ? 1 : rightId < leftId ? -1 : 0;
}

export function compareTerminalArtifactsNewestFirst(left, right) {
  const byTime = Date.parse(right.createdAt) - Date.parse(left.createdAt);
  if (byTime !== 0) return byTime;
  if (left.source !== right.source) return 0;
  const leftId = BigInt(String(left.id));
  const rightId = BigInt(String(right.id));
  return rightId > leftId ? 1 : rightId < leftId ? -1 : 0;
}

export function findCrossChannelTimestampConflicts(artifacts) {
  const groups = new Map();
  for (const artifact of artifacts) {
    const headSha = String(artifact.headSha || "").toLowerCase();
    const second = Math.floor(Date.parse(artifact.createdAt) / 1_000);
    const key = `${headSha}\u0000${second}`;
    const group = groups.get(key) || [];
    group.push(artifact);
    groups.set(key, group);
  }
  const conflicts = [];
  for (const group of groups.values()) {
    if (new Set(group.map((artifact) => artifact.source)).size > 1) {
      const newestCreatedAt = group.reduce((newest, artifact) =>
        Date.parse(artifact.createdAt) > Date.parse(newest)
          ? artifact.createdAt
          : newest,
      group[0].createdAt);
      const second = Math.floor(Date.parse(newestCreatedAt) / 1_000);
      conflicts.push({
        message:
          `Cross-channel Codex terminal artifacts share ambiguous second ` +
          `${new Date(second * 1_000).toISOString()} on commit ${group[0].headSha}`,
        createdAt: newestCreatedAt,
        headSha: group[0].headSha,
      });
    }
  }
  return conflicts;
}

export function compareV2IssueCommentsOldestFirst(left, right) {
  const leftTime = isCanonicalUtcTimestamp(left?.created_at)
    ? Date.parse(left.created_at)
    : null;
  const rightTime = isCanonicalUtcTimestamp(right?.created_at)
    ? Date.parse(right.created_at)
    : null;
  if (leftTime !== null && rightTime !== null && leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  const leftId = BigInt(canonicalPositiveId(left?.id));
  const rightId = BigInt(canonicalPositiveId(right?.id));
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

export function compareV2CanonicalIdsAscending(left, right) {
  const leftId = BigInt(canonicalPositiveId(left?.id));
  const rightId = BigInt(canonicalPositiveId(right?.id));
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

export function compareV2LineageBoundaryIdsAscending(left, right) {
  const leftNumeric = canonicalPositiveId(left?.id);
  const rightNumeric = canonicalPositiveId(right?.id);
  if (leftNumeric && rightNumeric) {
    const leftId = BigInt(leftNumeric);
    const rightId = BigInt(rightNumeric);
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return compareV2OpaqueStringsAscending(left?.id, right?.id);
}

export function compareV2OpaqueStringsAscending(left, right) {
  const leftValue = String(left ?? "");
  const rightValue = String(right ?? "");
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}


export function hasAnyV2ProviderIdentitySignal(value) {
  return value?.user?.login === OFFICIAL_CODEX_BOT_LOGIN ||
    [value?.app, value?.performed_via_github_app]
      .some((app) => app?.slug === OFFICIAL_CODEX_APP_SLUG);
}

export function hasV2ProviderReactionIdentitySignal(reaction) {
  return reaction?.user?.login === OFFICIAL_CODEX_BOT_LOGIN &&
    (reaction?.content === "+1" || reaction?.content === "eyes");
}

export function v2InvalidProviderReactionProvenanceError(reaction) {
  return `Codex ${reaction?.content || "signal"} reaction ` +
    `${canonicalPositiveId(reaction?.id) || "<unknown>"} has invalid Bot provenance`;
}

export function isRelevantV2IssueComment(comment) {
  return Boolean(
    !isV2OfficialPullRequestReviewSummary(comment) &&
      (
        hasExactV2PhysicalReviewRequestShape(comment?.body) ||
        isV2EditedUnknownRequestBoundary(comment) ||
        hasAnyV2ProviderIdentitySignal(comment)
      ),
  );
}

export function sameV2PullRequestScope(
  left,
  right,
  leftSummaryCount = 0,
  rightSummaryCount = 0,
) {
  return canonicalJson(fingerprintV2PullRequestScope(left, leftSummaryCount)) ===
    canonicalJson(fingerprintV2PullRequestScope(right, rightSummaryCount)) &&
    left?.state === "open" &&
    right?.state === "open" &&
    left?.draft === false &&
    right?.draft === false &&
    left?.merged !== true &&
    right?.merged !== true &&
    !left?.merged_at &&
    !right?.merged_at;
}

export function sameV2PullRequestScopeWithoutCommentCount(left, right) {
  const leftScope = fingerprintV2PullRequestScope(left);
  const rightScope = fingerprintV2PullRequestScope(right);
  delete leftScope.comments;
  delete rightScope.comments;
  return canonicalJson(leftScope) === canonicalJson(rightScope) &&
    left?.state === "open" &&
    right?.state === "open" &&
    left?.draft === false &&
    right?.draft === false &&
    left?.merged !== true &&
    right?.merged !== true &&
    !left?.merged_at &&
    !right?.merged_at;
}

export function sameV2RepositoryScope(left, right) {
  return canonicalJson(fingerprintV2RepositoryScope(left)) ===
    canonicalJson(fingerprintV2RepositoryScope(right));
}

export function fingerprintV2RepositoryScope(repository) {
  return {
    id: repository?.id ?? null,
    fullName: repository?.full_name ?? null,
    defaultBranch: repository?.default_branch ?? null,
    fork: repository?.fork ?? null,
  };
}

export function fingerprintV2PullRequestScope(pullRequest, diagnosticSummaryCount = 0) {
  const commentCount = pullRequest?.comments;
  const projectedCommentCount =
    Number.isSafeInteger(commentCount) && commentCount >= 0 &&
      Number.isSafeInteger(diagnosticSummaryCount) && diagnosticSummaryCount >= 0 &&
      diagnosticSummaryCount <= commentCount
      ? commentCount - diagnosticSummaryCount
      : commentCount ?? null;
  return {
    number: pullRequest?.number ?? null,
    state: pullRequest?.state ?? null,
    draft: pullRequest?.draft ?? null,
    merged: pullRequest?.merged === true,
    mergedAt: pullRequest?.merged_at ?? null,
    authorType: pullRequest?.user?.type ?? null,
    headSha: String(pullRequest?.head?.sha || "").toLowerCase(),
    testMergeSha: String(pullRequest?.merge_commit_sha || "").toLowerCase() || null,
    headRef: pullRequest?.head?.ref ?? null,
    headRepositoryId: pullRequest?.head?.repo?.id ?? null,
    headRepositoryFullName: pullRequest?.head?.repo?.full_name ?? null,
    headAuthorType: pullRequest?.head?.user?.type ?? null,
    baseSha: String(pullRequest?.base?.sha || "").toLowerCase(),
    baseRef: pullRequest?.base?.ref ?? null,
    baseRepositoryId: pullRequest?.base?.repo?.id ?? null,
    baseRepositoryFullName: pullRequest?.base?.repo?.full_name ?? null,
    // Raw counts are still checked against each other and trusted summary
    // deltas by sameV2InventoryCounts; fingerprints track only real comments.
    comments: projectedCommentCount,
    commits: pullRequest?.commits ?? null,
  };
}

export function sameV2InventoryCounts(
  left,
  right,
  leftSummaryCount = null,
  rightSummaryCount = null,
) {
  if (!sameOptionalV2Count(left?.commits, right?.commits)) return false;
  if (sameOptionalV2Count(left?.comments, right?.comments)) return true;
  return Number.isSafeInteger(left?.comments) && left.comments >= 0 &&
    Number.isSafeInteger(right?.comments) && right.comments >= 0 &&
    Number.isSafeInteger(leftSummaryCount) && leftSummaryCount >= 0 &&
    Number.isSafeInteger(rightSummaryCount) && rightSummaryCount >= 0 &&
    right.comments - left.comments === rightSummaryCount - leftSummaryCount;
}

export function sameOptionalV2Count(left, right) {
  if (left === undefined && right === undefined) return true;
  return Number.isSafeInteger(left) && left >= 0 && left === right;
}

export function requireMatchingV2InventoryCount(
  expected,
  items,
  label,
  { allowMismatch = false } = {},
) {
  if (expected === undefined) return true;
  if (!Number.isSafeInteger(expected) || expected < 0) {
    throw new V2RuntimeFailure(`Pull-request ${label} count is invalid`);
  }
  if (items.length !== expected) {
    if (allowMismatch) return false;
    throw new V2RuntimeFailure(
      `Pull-request ${label} inventory changed while loading: ${items.length} of ${expected}`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  return true;
}

export function fingerprintIssueComment(comment) {
  return {
    id: String(comment?.id ?? ""),
    body: comment?.body ?? null,
    createdAt: comment?.created_at ?? null,
    updatedAt: comment?.updated_at ?? null,
    author: fingerprintActor(comment?.user),
    appSlugs: [comment?.app?.slug ?? null, comment?.performed_via_github_app?.slug ?? null],
    authorAssociation: comment?.author_association ?? null,
  };
}

export function fingerprintReview(review) {
  return {
    id: String(review?.id ?? ""),
    body: review?.body ?? null,
    state: review?.state ?? null,
    commitId: review?.commit_id ?? null,
    submittedAtAbsent: review?.submitted_at === null || review?.submitted_at === undefined,
    submittedAt: review?.submitted_at ?? review?.created_at ?? null,
    author: fingerprintActor(review?.user),
    appSlugs: [review?.app?.slug ?? null, review?.performed_via_github_app?.slug ?? null],
  };
}

export function fingerprintReviewIdentity(review) {
  return {
    id: String(review?.id ?? ""),
    author: fingerprintActor(review?.user),
    appSlugs: [review?.app?.slug ?? null, review?.performed_via_github_app?.slug ?? null],
  };
}

export function fingerprintReaction(reaction) {
  return {
    id: String(reaction?.id ?? ""),
    content: reaction?.content ?? null,
    createdAt: reaction?.created_at ?? null,
    author: fingerprintActor(reaction?.user),
  };
}

export function fingerprintActor(actor) {
  return { login: actor?.login ?? null, type: actor?.type ?? null };
}

export async function mapV2Bounded(items, concurrency, worker) {
  if (!Array.isArray(items) || !Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new TypeError("mapV2Bounded requires an array and positive concurrency");
  }
  const results = new Array(items.length);
  let cursor = 0;
  let firstFailure = null;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (firstFailure === null) {
      const index = cursor;
      if (index >= items.length) return;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (firstFailure === null) firstFailure = error;
      }
    }
  });
  await Promise.all(workers);
  if (firstFailure !== null) throw firstFailure;
  return results;
}

export function requiredValue(environment, name) {
  const value = String(environment[name] || "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function runtimeValue(environment, internalName, actionInputName) {
  if (Object.hasOwn(environment, internalName)) {
    return String(environment[internalName] ?? "");
  }
  return String(environment[actionInputName] ?? "");
}

export function requiredRuntimeValue(environment, internalName, actionInputName) {
  const value = runtimeValue(environment, internalName, actionInputName).trim();
  if (!value) throw new Error(`${actionInputName} is required`);
  return value;
}

export function stripSlashes(value) {
  return String(value).replace(/\/+$/u, "");
}

export function readEvent(path) {
  if (!path) throw new V2RuntimeFailure("GITHUB_EVENT_PATH is required for v2 events");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new V2RuntimeFailure(`Cannot read GitHub event payload: ${error.message}`);
  }
  if (!isPlainRecord(parsed)) throw new V2RuntimeFailure("GitHub event payload must be an object");
  return parsed;
}

