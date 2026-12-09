import {
  FULL_SHA,
  OFFICIAL_CODEX_APP_SLUG,
  OFFICIAL_CODEX_BOT_LOGIN,
  canonicalJson,
  canonicalPositiveId,
  isCanonicalUtcTimestamp,
  isPlainRecord,
} from "./v2-common.mjs";
import { V2RuntimeFailure } from "./v2-github-client.mjs";

export const V2_CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER =
  "<!-- codex-pull-request-review-summary -->";

export function hasExactProviderIdentity(value, { allowMissingApp = false } = {}) {
  if (
    value?.user?.login !== OFFICIAL_CODEX_BOT_LOGIN ||
    value?.user?.type !== "Bot"
  ) {
    return false;
  }
  const apps = [value?.app, value?.performed_via_github_app]
    .filter((app) => app != null);
  return apps.every((app) => app?.slug === OFFICIAL_CODEX_APP_SLUG) &&
    (allowMissingApp || apps.length > 0);
}

export function hasV2OfficialSummaryMarkerBody(body) {
  if (typeof body !== "string") return false;
  const marker = V2_CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER;
  return body === marker ||
    body.startsWith(`${marker}\n`) ||
    body.startsWith(`${marker}\r\n`);
}

export function isV2OfficialPullRequestReviewSummary(comment) {
  return hasExactProviderIdentity(comment) &&
    hasV2OfficialSummaryMarkerBody(comment?.body);
}

export function isV2KnownOfficialSummary(comment) {
  return isV2OfficialPullRequestReviewSummary(comment);
}

export function selectV2NativeReviewCompletion(
  comments,
  headSha,
  baseEpoch,
  { timed = false } = {},
) {
  const summaries = (comments ?? []).filter(isV2OfficialPullRequestReviewSummary);
  if (summaries.length !== 1 || !FULL_SHA.test(headSha)) return null;
  const comment = summaries[0];
  const id = canonicalPositiveId(comment.id);
  if (
    !id || !isCanonicalUtcTimestamp(comment.created_at) ||
    !isCanonicalUtcTimestamp(comment.updated_at) ||
    Date.parse(comment.updated_at) < Date.parse(comment.created_at)
  ) return null;
  // The typed v1 frame is optional supplemental evidence. Display prose,
  // unknown versions and malformed frames retain diagnostic-only treatment.
  const frames = [...comment.body.matchAll(
    /^<!-- codex-review-state:v1 (.+) -->\r?$/gmu,
  )];
  if (frames.length !== 1 || frames[0].index !== comment.body.indexOf("\n") + 1) {
    return null;
  }
  let state;
  try {
    state = JSON.parse(frames[0][1]);
  } catch {
    return null;
  }
  const review = isPlainRecord(state) && state.code_review;
  if (
    !isPlainRecord(review) || review.commit_sha !== headSha ||
    review.status !== "completed" || review.has_any_findings !== false ||
    review.has_unresolved_findings !== false
  ) return null;
  let completedAt = null;
  if (baseEpoch?.event != null) {
    const epochAt = baseEpoch.event.createdAt;
    if (!isCanonicalUtcTimestamp(epochAt)) return null;
    if (timed) {
      completedAt = readV2NativeCodeReviewCompletedAt(comment, headSha);
      // The timeline can be second-resolution. Do not order two events in
      // the same second using the extra precision of only one of them.
      if (completedAt === null ||
        Math.floor(Date.parse(completedAt) / 1_000) * 1_000 <= Date.parse(epochAt)) {
        return null;
      }
    } else if (Date.parse(comment.created_at) <= Date.parse(epochAt)) {
      // An aggregate edit is not a new review. The old path only trusts the
      // original creation time; the timed path needs a separate PR reaction.
      return null;
    }
  } else if (timed) {
    return null;
  }
  // Protect code-review state and carrier provenance. Display/footer updates,
  // security-review activity and the aggregate's edit clock are not that state.
  const appIdentity = (app) => app == null ? null : ({
    id: app.id ?? null, slug: app.slug,
    owner: app.owner == null ? null : { id: app.owner.id, login: app.owner.login },
  });
  const fingerprint = canonicalJson({
    id, headSha, createdAt: comment.created_at, url: comment.html_url,
    user: { id: comment.user.id ?? null, login: comment.user.login, type: comment.user.type },
    app: appIdentity(comment.app),
    performedViaApp: appIdentity(comment.performed_via_github_app),
    ...(timed ? { completedAt } : {}),
    codeReview: {
      commitSha: review.commit_sha, status: review.status,
      hasAnyFindings: review.has_any_findings,
      hasUnresolvedFindings: review.has_unresolved_findings,
    },
  });
  return { id, headSha, comment, fingerprint, completedAt };
}

export function readV2NativeCodeReviewCompletedAt(comment, headSha) {
  const lines = comment.body.split(/\r?\n/u);
  const header = "| Review | Status | Commit | Review trigger |";
  const table = lines.indexOf(header);
  if (table < 0 || table !== lines.lastIndexOf(header) ||
    lines[table + 1] !== "| --- | --- | --- | --- |") return null;
  const rows = [];
  for (let index = table + 2; index < lines.length && lines[index].startsWith("|"); index += 1) {
    if (lines[index].startsWith("| 📝 **Code Review** |")) rows.push(lines[index]);
  }
  if (rows.length !== 1) return null;
  const match = /^\| 📝 \*\*Code Review\*\* \| ✅ \*\*Completed\*\* <relative-time datetime="([^"]+)">\1<\/relative-time> \| `([a-f0-9]{7,40})` \| [^|]+ \|$/u.exec(rows[0]);
  if (!match || !headSha.startsWith(match[2])) return null;
  const completedAt = match[1];
  const timestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/u.exec(completedAt);
  if (!timestamp || !isCanonicalUtcTimestamp(`${timestamp[1]}.${(timestamp[2] ?? "").slice(0, 3).padEnd(3, "0")}Z`)) {
    return null;
  }
  const completedMs = Date.parse(completedAt);
  if (!Number.isFinite(completedMs) || completedMs < Date.parse(comment.created_at) ||
    completedMs >= Math.floor(Date.parse(comment.updated_at) / 1_000) * 1_000 + 1_000) return null;
  return completedAt;
}

export async function loadV2NativeReviewCompletion(
  client,
  config,
  budget,
  comments,
  headSha,
  baseEpoch,
  observedIssueCommentEdits,
  {
    requireIssueCommentShape,
    requireReactionShape,
    fingerprintReaction,
    poisonObservedHistory,
  },
) {
  let completion = selectV2NativeReviewCompletion(comments, headSha, baseEpoch);
  if (!completion) {
    completion = selectV2NativeReviewCompletion(comments, headSha, baseEpoch, { timed: true });
    if (!completion) return null;
    const botId = canonicalPositiveId(completion.comment.user.id);
    if (!botId) return null;
    // Only the verifier has issues: read. Keep controller adoption on its
    // existing summarized-state path, with no extra permissions or triggers.
    const reactions = await client.paginate(
      `${config.repoPath}/issues/${config.prNumber}/reactions`,
      { budget, label: "pull-request body reactions", validate: requireReactionShape },
    );
    // The PR-reaction endpoint can label the real connector as User. Bind
    // the immutable account ID to the authenticated summary author instead.
    const official = reactions.filter(({ user }) =>
      user.login === OFFICIAL_CODEX_BOT_LOGIN && canonicalPositiveId(user.id) === botId
    );
    const thumbs = official.filter(({ content }) => content === "+1");
    const plusOne = thumbs.length === 1 ? thumbs[0] : null;
    if (!plusOne ||
      Date.parse(plusOne.created_at) < Math.floor(Date.parse(completion.completedAt) / 1_000) * 1_000 ||
      official.some(({ content, created_at }) =>
        content === "eyes" && Date.parse(created_at) >= Date.parse(plusOne.created_at))) return null;
    completion.reaction = fingerprintReaction(plusOne);
  }
  await exactRefetchV2NativeReviewCompletion(
    client,
    config,
    budget,
    completion,
    baseEpoch,
    observedIssueCommentEdits,
    { requireIssueCommentShape, poisonObservedHistory },
  );
  return completion;
}

export async function exactRefetchV2NativeReviewCompletion(
  client,
  config,
  budget,
  completion,
  baseEpoch,
  observedIssueCommentEdits,
  { requireIssueCommentShape, poisonObservedHistory },
) {
  let current;
  try {
    ({ data: current } = await client.request(
      "GET", `${config.repoPath}/issues/comments/${completion.id}`, undefined,
      { budget, safeRead: true },
    ));
  } catch (error) {
    if (error?.httpStatus !== 404) throw error;
    throw new V2RuntimeFailure("Native Codex completion disappeared during readback", {
      recoveryCode: "wait_then_reconcile",
    });
  }
  budget.consumeObjects(1, `native review completion readback ${completion.id}`);
  requireIssueCommentShape(current, "native review completion readback");
  if (
    canonicalPositiveId(current.id) !== completion.id ||
    !isV2OfficialPullRequestReviewSummary(current)
  ) {
    throw poisonObservedHistory(
      observedIssueCommentEdits,
      `Native Codex summary ${completion.id} changed identity or lost its current marker`,
    );
  }
  const mode = { timed: completion.completedAt !== null };
  const reread = selectV2NativeReviewCompletion([current], completion.headSha, baseEpoch, mode);
  if (reread?.fingerprint !== completion.fingerprint) {
    throw new V2RuntimeFailure("Native Codex completion changed during readback", {
      recoveryCode: "wait_then_reconcile",
    });
  }
  // Original authorship survives maintainer edits. Independently authenticate
  // the current body/editor before using this deliberately mutable carrier.
  const { data } = await client.request("POST", "/graphql", {
    query: `query CodexReviewGateNativeCompletion($id: ID!) {
      node(id: $id) { __typename ... on IssueComment {
        id databaseId: fullDatabaseId url body createdAt updatedAt lastEditedAt
        author { __typename login ... on Bot { id } }
        editor { __typename login ... on Bot { id } }
      } }
    }`,
    variables: { id: current.node_id },
  }, { budget, safeRead: true });
  budget.consumePage("native review completion editor");
  budget.consumeObjects(3, "native review completion and author/editor");
  const node = data?.data?.node;
  const officialActor = (actor) => actor?.__typename === "Bot" &&
    actor.login === OFFICIAL_CODEX_APP_SLUG &&
    typeof current.user.node_id === "string" && current.user.node_id !== "" &&
    actor.id === current.user.node_id;
  const unedited = node?.lastEditedAt === null && node?.editor === null &&
    isCanonicalUtcTimestamp(node?.createdAt) &&
    isCanonicalUtcTimestamp(node?.updatedAt) &&
    Date.parse(node.createdAt) === Date.parse(node.updatedAt);
  if (
    (Array.isArray(data?.errors) && data.errors.length > 0) ||
    typeof current.node_id !== "string" || !current.node_id ||
    node?.__typename !== "IssueComment" || node.id !== current.node_id ||
    canonicalPositiveId(node.databaseId) !== completion.id ||
    node.url !== current.html_url ||
    !isCanonicalUtcTimestamp(node.createdAt) ||
    Date.parse(node.createdAt) !== Date.parse(current.created_at) ||
    !officialActor(node.author)
  ) {
    throw new V2RuntimeFailure("Native Codex completion lacks trustworthy current editor provenance", {
      recoveryCode: "wait_then_reconcile",
    });
  }
  if (!hasV2OfficialSummaryMarkerBody(node.body)) {
    throw poisonObservedHistory(observedIssueCommentEdits,
      `Native Codex summary ${completion.id} lost its marker in the editor readback`);
  }
  if (!(officialActor(node.editor) || unedited)) {
    throw new V2RuntimeFailure("Native Codex completion has an unauthenticated current editor", {
      recoveryCode: "wait_then_reconcile",
    });
  }
  const authenticated = selectV2NativeReviewCompletion([{
    ...current, body: node.body, updated_at: node.updatedAt,
  }], completion.headSha, baseEpoch, mode);
  if (authenticated?.fingerprint !== completion.fingerprint) {
    throw new V2RuntimeFailure("Native Codex completion changed in the editor readback", {
      recoveryCode: "wait_then_reconcile",
    });
  }
}
