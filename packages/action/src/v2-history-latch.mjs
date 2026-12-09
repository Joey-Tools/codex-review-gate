import {
  FULL_SHA,
  V2_REACTION_FETCH_CONCURRENCY,
  canonicalJson,
  canonicalPositiveId,
  isCanonicalUtcTimestamp,
  isNonNegativeSafeInteger,
  isPlainRecord,
} from "./v2-common.mjs";
import {
  V2RuntimeFailure,
} from "./v2-github-client.mjs";
import {
  hasV2OfficialSummaryMarkerBody,
  isV2KnownOfficialSummary,
  isV2OfficialPullRequestReviewSummary,
} from "./v2-native-completion.mjs";
import {
  compareV2OpaqueStringsAscending,
  fingerprintIssueComment,
  fingerprintReview,
  fingerprintReviewIdentity,
  hasAnyV2ProviderIdentitySignal,
  mapV2Bounded,
  requireV2IssueCommentShape,
  requireV2ReviewShape,
} from "./v2-request-protocol.mjs";

export const V2_DELETED_COMMENTS_PAGE_SIZE = 100;
export const V2_OBSERVED_HISTORY_POISON = Symbol("v2-observed-history-poison");
export const V2_OBSERVED_HISTORY_COUNT_FLOOR = Symbol("v2-observed-history-count-floor");
export const V2_OBSERVED_HISTORY_RAW_IDENTITIES = Symbol(
  "v2-observed-history-raw-identities",
);
export const V2_OBSERVED_HISTORY_PARTIAL_FACTS = Symbol(
  "v2-observed-history-partial-facts",
);
export const V2_OBSERVED_BASE_EPOCH_COUNT_FLOOR = Symbol(
  "v2-observed-base-epoch-count-floor",
);
export const V2_OBSERVED_BASE_EPOCH_LATEST = Symbol(
  "v2-observed-base-epoch-latest",
);
export const V2_OBSERVED_CARRIER_FINGERPRINTS = Symbol(
  "v2-observed-carrier-fingerprints",
);
export const V2_OBSERVED_DIAGNOSTIC_SUMMARY_IDS = Symbol(
  "v2-observed-diagnostic-summary-ids",
);
export const V2_PENDING_REVIEW_DELETION_CONFIRMATIONS = Symbol(
  "v2-pending-review-deletion-confirmations",
);
export const V2_CONFIRMED_DELETED_PENDING_REVIEW_FINGERPRINTS = Symbol(
  "v2-confirmed-deleted-pending-review-fingerprints",
);
export const V2_DELETED_COMMENTS_QUERY = `query CodexReviewGateDeletedComments(
  $owner: String!
  $repo: String!
  $number: Int!
  $cursor: String
  $commentCursor: String
  $includeDeleted: Boolean!
  $includeComments: Boolean!
  $includeBaseEpoch: Boolean = false
) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    pullRequest(number: $number) {
      number
      baseEpochTimelineItems: timelineItems(
        last: 1
        itemTypes: [BASE_REF_CHANGED_EVENT, BASE_REF_FORCE_PUSHED_EVENT]
      ) @include(if: $includeBaseEpoch) {
        filteredCount
        pageCount
        nodes {
          __typename
          ... on BaseRefChangedEvent {
            id
            createdAt
            previousRefName
            currentRefName
            actor { __typename login }
          }
          ... on BaseRefForcePushedEvent {
            id
            createdAt
            beforeCommit { oid }
            afterCommit { oid }
            ref { name }
            actor { __typename login }
          }
        }
      }
      timelineItems(
        first: ${V2_DELETED_COMMENTS_PAGE_SIZE}
        after: $cursor
        itemTypes: [COMMENT_DELETED_EVENT]
      ) @include(if: $includeDeleted) {
        totalCount
        filteredCount
        pageCount
        nodes {
          __typename
          ... on CommentDeletedEvent {
            id
            createdAt
            actor { __typename login }
            deletedCommentAuthor { __typename login }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
      comments(
        first: ${V2_DELETED_COMMENTS_PAGE_SIZE}
        after: $commentCursor
      ) @include(if: $includeComments) {
        totalCount
        nodes {
          databaseId: fullDatabaseId
          body
          createdAt
          updatedAt
          lastEditedAt
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

export async function exactRefetchV2RelevantObjects(
  client,
  config,
  budget,
  issueComments,
  reviews,
  authorizedRequests,
  observedIssueCommentEdits = null,
  diagnosticSummaryIds = new Set(),
) {
  const authorizedRequestIds = new Set(
    (authorizedRequests ?? []).map((request) =>
      String(request.id ?? request.comment?.id),
    ),
  );
  const commentsById = new Map();
  for (const comment of issueComments) {
    const id = canonicalPositiveId(comment?.id);
    if (!id) continue;
    if (isV2KnownOfficialSummary(comment)) continue;
    const providerCandidate = hasAnyV2ProviderIdentitySignal(comment);
    if (
      providerCandidate ||
      authorizedRequestIds.has(id)
    ) {
      commentsById.set(id, comment);
    }
  }
  const comments = [...commentsById.values()];
  const relevantReviews = reviews.filter((review) =>
    hasAnyV2ProviderIdentitySignal(review)
  );
  await mapV2Bounded(comments, V2_REACTION_FETCH_CONCURRENCY, async (comment) => {
    const id = canonicalPositiveId(comment.id);
    const { data } = await client.request(
      "GET",
      `${config.repoPath}/issues/comments/${id}`,
      undefined,
      { budget, safeRead: true },
    );
    budget.consumeObjects(1, `exact issue-comment refetch ${id}`);
    requireV2IssueCommentShape(data, `exact issue-comment refetch ${id}`);
    rememberV2ObservedCarrierFingerprint(
      observedIssueCommentEdits,
      "rest",
      id,
      canonicalJson(fingerprintIssueComment(data)),
    );
    if (canonicalJson(fingerprintIssueComment(data)) !== canonicalJson(fingerprintIssueComment(comment))) {
      throw poisonV2ObservedHistory(
        observedIssueCommentEdits,
        `Issue comment ${id} changed during exact refetch`,
      );
    }
  });
  await mapV2Bounded(relevantReviews, V2_REACTION_FETCH_CONCURRENCY, async (review) => {
    const id = canonicalPositiveId(review.id);
    const { data } = await client.request(
      "GET",
      `${config.repoPath}/pulls/${config.prNumber}/reviews/${id}`,
      undefined,
      { budget, safeRead: true },
    );
    budget.consumeObjects(1, `exact review refetch ${id}`);
    requireV2ReviewShape(data, `exact review refetch ${id}`);
    const listedFingerprint = fingerprintReview(review);
    const refetchedFingerprint = fingerprintReview(data);
    // The review's actor/App provenance is immutable across list and exact
    // reads, including the permitted draft lifecycle transitions. Check it
    // before the lifecycle branch so a PENDING change cannot conceal identity
    // drift.
    rememberV2ObservedCarrierFingerprint(
      observedIssueCommentEdits,
      "review-identity",
      id,
      canonicalJson(fingerprintReviewIdentity(data)),
    );
    if (canonicalJson(refetchedFingerprint) !== canonicalJson(listedFingerprint)) {
      if (isV2AdmittedPendingReviewTransition(listedFingerprint, refetchedFingerprint)) {
        // Do not persist an exact-only draft update or terminal value yet.
        // GitHub's list and exact-object endpoints can converge at different
        // times; retaining it would turn a later list response into a false
        // lifecycle conflict. The next complete snapshot must observe the
        // changed review through the normal list path.
        const transition = refetchedFingerprint.state === "PENDING"
          ? "changed while pending"
          : "submitted";
        throw new V2RuntimeFailure(
          `Pull-request review ${id} ${transition} during exact refetch`,
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      rememberV2ObservedReviewFingerprint(
        observedIssueCommentEdits,
        id,
        data,
      );
      throw poisonV2ObservedHistory(
        observedIssueCommentEdits,
        `Pull-request review ${id} changed during exact refetch`,
      );
    }
    rememberV2ObservedReviewFingerprint(
      observedIssueCommentEdits,
      id,
      data,
    );
  });
}

export async function exactRefetchV2MissingPendingReviews(
  client,
  config,
  budget,
  missingPendingReviews,
  observedIssueCommentEdits,
) {
  for (const { id, fingerprint: listedFingerprint } of missingPendingReviews ?? []) {
    let data;
    try {
      ({ data } = await client.request(
        "GET",
        `${config.repoPath}/pulls/${config.prNumber}/reviews/${id}`,
        undefined,
        { budget, safeRead: true },
      ));
    } catch (error) {
      if (error?.httpStatus !== 404) throw error;
      // A missing list entry can be endpoint lag, not deletion. Require two
      // exact 404 observations on separate complete-snapshot attempts before
      // allowing a deleted unsubmitted draft to stop vetoing a prior clean.
      // Submitted reviews cannot be deleted. If the draft subsequently
      // reappears, its immutable identity/App/commit binding must still match
      // and it resumes its ordinary PENDING liveness lock.
      if (!recordV2PendingReviewDeletionConfirmation(
        observedIssueCommentEdits,
        id,
      )) {
        throw new V2RuntimeFailure(
          `Pull-request review ${id} is absent from the list and awaiting a second exact deletion confirmation`,
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      confirmV2PendingReviewDeletion(
        observedIssueCommentEdits,
        id,
        listedFingerprint,
      );
      throw new V2RuntimeFailure(
        `Pull-request review ${id} deletion was confirmed; retry from a fresh complete snapshot`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    budget.consumeObjects(1, `exact missing pending review ${id}`);
    requireV2ReviewShape(data, `exact missing pending review ${id}`);
    const refetchedFingerprint = fingerprintReview(data);
    rememberV2ObservedCarrierFingerprint(
      observedIssueCommentEdits,
      "review-identity",
      id,
      canonicalJson(fingerprintReviewIdentity(data)),
    );
    clearV2PendingReviewDeletionConfirmation(observedIssueCommentEdits, id);
    if (isV2PendingReviewDraftTransition(listedFingerprint, refetchedFingerprint)) {
      throw new V2RuntimeFailure(
        `Pull-request review ${id} remains pending but is absent from the review list`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    if (isV2PendingReviewSubmissionTransition(listedFingerprint, refetchedFingerprint)) {
      throw new V2RuntimeFailure(
        `Pull-request review ${id} submitted while absent from the review list`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    rememberV2ObservedReviewFingerprint(observedIssueCommentEdits, id, data);
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      `Previously observed pending pull-request review ${id} changed while absent from the review list`,
    );
  }
}


export async function loadV2CommentHistory(
  client,
  config,
  budget,
  observedDeletedCommentEvents = null,
  observedIssueCommentEdits = null,
  {
    includeBaseEpoch = false,
    observedBaseEpoch = null,
    diagnosticSummaryIds = new Set(),
  } = {},
) {
  assertV2ObservedHistoryNotPoisoned(observedDeletedCommentEvents);
  assertV2ObservedHistoryNotPoisoned(observedIssueCommentEdits);
  assertV2ObservedHistoryNotPoisoned(observedBaseEpoch);
  const events = [];
  const eventIds = new Set();
  const rawEventIds = new Map();
  const edits = [];
  const editIds = new Set();
  const rawEditIds = new Map();
  const editFingerprints = new Map();
  const deletedCursors = new Set();
  const commentCursors = new Set();
  let cursor = null;
  let commentCursor = null;
  let includeDeleted = true;
  let includeComments = true;
  let includeBaseEpochOnNextPage = includeBaseEpoch;
  let baseEpoch = null;
  let expectedTimelineCount = null;
  let expectedDeletedCount = null;
  let expectedCommentCount = null;
  while (includeDeleted || includeComments) {
    const includeBaseEpochOnPage = includeBaseEpochOnNextPage;
    const { data } = await client.request(
      "POST",
      "/graphql",
      {
        query: V2_DELETED_COMMENTS_QUERY,
        variables: {
          owner: config.owner,
          repo: config.repo,
          number: config.prNumber,
          cursor,
          commentCursor,
          includeDeleted,
          includeComments,
          ...(includeBaseEpochOnPage ? { includeBaseEpoch: true } : {}),
        },
      },
      { budget, safeRead: true },
    );
    budget.consumePage("pull-request comment history");
    const partialPullRequest = data?.data?.repository?.pullRequest;
    const latchedPage = latchV2VisibleCommentHistoryNodes({
      pullRequest: partialPullRequest,
      includeDeleted,
      includeComments,
      observedDeletedCommentEvents,
      observedIssueCommentEdits,
      diagnosticSummaryIds,
      deletedEventsSeen: events.length,
      rawEventIds,
      rawEditIds,
    });
    const fingerprintError = rememberV2PageIssueCommentFingerprints(
      latchedPage.pageEdits,
      editFingerprints,
      observedIssueCommentEdits,
    );
    latchedPage.error ??= fingerprintError;
    const baseEpochRead = includeBaseEpochOnPage
      ? inspectV2BaseEpochConnection(
          partialPullRequest?.baseEpochTimelineItems,
          observedBaseEpoch,
        )
      : null;
    const observationError = latchedPage.error ?? baseEpochRead?.error ?? null;
    if (
      !isPlainRecord(data) ||
      (data.errors !== undefined &&
        (!Array.isArray(data.errors) || data.errors.length > 0)) ||
      !isPlainRecord(data.data) ||
      !isPlainRecord(data.data.repository) ||
      data.data.repository.nameWithOwner !== config.repository ||
      !isPlainRecord(data.data.repository.pullRequest) ||
      data.data.repository.pullRequest.number !== config.prNumber
    ) {
      const message =
        "GitHub GraphQL comment-history response was incomplete or inconsistent";
      if (observationError) throw observationError;
      throw new V2RuntimeFailure(message, {
        recoveryCode: "wait_then_reconcile",
      });
    }
    if (observationError) throw observationError;
    const pullRequest = data.data.repository.pullRequest;
    const { pageEvents, pageEdits } = latchedPage;
    let pageObjects = 2 + (baseEpochRead?.nodeCount ?? 0);
    if (baseEpochRead) baseEpoch = baseEpochRead.value;
    if (includeDeleted) {
      const connection = pullRequest.timelineItems;
      const pageInfo = connection?.pageInfo;
      const expectedRemainingDeleted = expectedDeletedCount === null
        ? connection?.filteredCount
        : expectedDeletedCount - events.length;
      if (
        !isPlainRecord(connection) ||
        !isNonNegativeSafeInteger(connection.totalCount) ||
        !isNonNegativeSafeInteger(connection.filteredCount) ||
        !isNonNegativeSafeInteger(connection.pageCount) ||
        !Array.isArray(connection.nodes) ||
        connection.nodes.length > V2_DELETED_COMMENTS_PAGE_SIZE ||
        connection.pageCount !== connection.nodes.length ||
        connection.totalCount < events.length + connection.filteredCount ||
        connection.filteredCount !== expectedRemainingDeleted ||
        connection.nodes.length > connection.filteredCount ||
        !isValidV2GraphQlPageInfo(pageInfo, connection.nodes.length) ||
        pageInfo.hasNextPage !==
          (connection.nodes.length < connection.filteredCount)
      ) {
        throw new V2RuntimeFailure(
          "GitHub GraphQL deleted-comment connection was incomplete or inconsistent",
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      if (expectedDeletedCount === null) {
        expectedTimelineCount = connection.totalCount;
        expectedDeletedCount = connection.filteredCount;
      } else if (connection.totalCount !== expectedTimelineCount) {
        throw new V2RuntimeFailure(
          "GitHub GraphQL timeline total count changed during deleted-comment pagination",
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      pageObjects += connection.nodes.length;
      for (const event of pageEvents) {
        if (eventIds.has(event.id)) {
          throw poisonV2ObservedHistory(
            observedDeletedCommentEvents,
            `GitHub GraphQL deleted-comment event ${event.id} appeared more than once`,
          );
        }
        eventIds.add(event.id);
        events.push(event);
      }
      if (pageInfo.hasNextPage) {
        if (deletedCursors.has(pageInfo.endCursor)) {
          throw new V2RuntimeFailure(
            "GitHub GraphQL deleted-comment pagination repeated a cursor",
            { recoveryCode: "wait_then_reconcile" },
          );
        }
        deletedCursors.add(pageInfo.endCursor);
        cursor = pageInfo.endCursor;
      } else {
        if (events.length !== expectedDeletedCount) {
          throw new V2RuntimeFailure(
            `GitHub GraphQL deleted-comment inventory was incomplete: ` +
              `${events.length} of ${expectedDeletedCount}`,
            { recoveryCode: "wait_then_reconcile" },
          );
        }
        includeDeleted = false;
      }
    }
    if (includeComments) {
      const connection = pullRequest.comments;
      const pageInfo = connection?.pageInfo;
      if (
        !isPlainRecord(connection) ||
        !isNonNegativeSafeInteger(connection.totalCount) ||
        !Array.isArray(connection.nodes) ||
        connection.nodes.length > V2_DELETED_COMMENTS_PAGE_SIZE ||
        connection.nodes.length > connection.totalCount - edits.length ||
        !isValidV2GraphQlPageInfo(pageInfo, connection.nodes.length) ||
        pageInfo.hasNextPage !==
          (connection.nodes.length < connection.totalCount - edits.length)
      ) {
        throw new V2RuntimeFailure(
          "GitHub GraphQL issue-comment edit connection was incomplete or inconsistent",
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      if (expectedCommentCount === null) {
        expectedCommentCount = connection.totalCount;
      } else if (connection.totalCount !== expectedCommentCount) {
        throw new V2RuntimeFailure(
          "GitHub GraphQL issue-comment total count changed during pagination",
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      pageObjects += connection.nodes.length;
      for (const edit of pageEdits) {
        const fingerprint = canonicalJson(edit);
        if (editIds.has(edit.id)) {
          throw poisonV2ObservedHistory(
            observedIssueCommentEdits,
            `GitHub GraphQL issue-comment ${edit.id} appeared more than once`,
          );
        }
        editIds.add(edit.id);
        editFingerprints.set(edit.id, fingerprint);
        edits.push(edit);
      }
      if (pageInfo.hasNextPage) {
        if (commentCursors.has(pageInfo.endCursor)) {
          throw new V2RuntimeFailure(
            "GitHub GraphQL issue-comment pagination repeated a cursor",
            { recoveryCode: "wait_then_reconcile" },
          );
        }
        commentCursors.add(pageInfo.endCursor);
        commentCursor = pageInfo.endCursor;
      } else {
        if (edits.length !== expectedCommentCount) {
          throw new V2RuntimeFailure(
            `GitHub GraphQL issue-comment inventory was incomplete: ` +
              `${edits.length} of ${expectedCommentCount}`,
            { recoveryCode: "wait_then_reconcile" },
          );
        }
        includeComments = false;
      }
    }
    budget.consumeObjects(pageObjects, "pull-request comment history");
    includeBaseEpochOnNextPage = false;
  }
  retainV2ObservedHistoryRawIdentities(
    observedDeletedCommentEvents,
    events.map((event) => event.id),
    "deleted-comment event",
  );
  retainV2ObservedHistoryRawIdentities(
    observedIssueCommentEdits,
    edits
      .filter((edit) => edit.diagnosticSummary !== true)
      .map((edit) => edit.id),
    "issue-comment",
  );
  retainV2ObservedCarrierFingerprints(
    observedIssueCommentEdits,
    "graphql",
    edits
      .filter((edit) => edit.diagnosticSummary !== true)
      .map((edit) => [edit.id, canonicalJson(edit)]),
  );
  rememberV2ObservedHistoryCount(
    observedIssueCommentEdits,
    expectedCommentCount - edits.filter((edit) => edit.diagnosticSummary === true).length,
    "issue-comment",
  );
  return {
    baseEpoch,
    deletedCommentEvents: events.sort((left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
      compareV2OpaqueStringsAscending(left.id, right.id)
    ),
    issueCommentEdits: edits.sort((left, right) =>
      BigInt(left.id) < BigInt(right.id) ? -1 : BigInt(left.id) > BigInt(right.id) ? 1 : 0
    ),
  };
}

export async function loadV2LatestBaseEpoch(client, config, budget, observedBaseEpoch) {
  const { data } = await client.request(
    "POST",
    "/graphql",
    {
      query: V2_DELETED_COMMENTS_QUERY,
      variables: {
        owner: config.owner,
        repo: config.repo,
        number: config.prNumber,
        cursor: null,
        commentCursor: null,
        includeDeleted: false,
        includeComments: false,
        includeBaseEpoch: true,
      },
    },
    { budget, safeRead: true },
  );
  budget.consumePage("pull-request latest base epoch");
  const pullRequest = data?.data?.repository?.pullRequest;
  const epochRead = inspectV2BaseEpochConnection(
    pullRequest?.baseEpochTimelineItems,
    observedBaseEpoch,
  );
  if (epochRead.error) throw epochRead.error;
  if (
    !isPlainRecord(data) ||
    (data.errors !== undefined &&
      (!Array.isArray(data.errors) || data.errors.length > 0)) ||
    !isPlainRecord(data.data) ||
    !isPlainRecord(data.data.repository) ||
    data.data.repository.nameWithOwner !== config.repository ||
    !isPlainRecord(pullRequest) ||
    pullRequest.number !== config.prNumber
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL latest base-epoch response was incomplete or inconsistent",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  budget.consumeObjects(2 + epochRead.nodeCount, "pull-request latest base epoch");
  return epochRead.value;
}

export function assertV2BaseEpochUnchanged(expected, observed, boundary) {
  if (canonicalJson(expected) !== canonicalJson(observed)) {
    throw new V2RuntimeFailure(
      `The latest base epoch changed ${boundary}; refusing to reuse or duplicate a review request`,
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
}

export function isV2ReviewRequestAfterBaseEpoch(comment, baseEpoch) {
  if (baseEpoch?.event === null || baseEpoch?.event === undefined) return "newer";
  const requestAt = isCanonicalUtcTimestamp(comment?.created_at)
    ? Date.parse(comment.created_at)
    : null;
  const epochAt = isCanonicalUtcTimestamp(baseEpoch.event.createdAt)
    ? Date.parse(baseEpoch.event.createdAt)
    : null;
  if (requestAt === null || epochAt === null) return "ambiguous";
  if (requestAt > epochAt) return "newer";
  if (requestAt < epochAt) return "older";
  return "ambiguous";
}

export function latchV2VisibleCommentHistoryNodes({
  pullRequest,
  includeDeleted,
  includeComments,
  observedDeletedCommentEvents,
  observedIssueCommentEdits,
  diagnosticSummaryIds,
  deletedEventsSeen,
  rawEventIds,
  rawEditIds,
}) {
  let pageEvents = [];
  let pageEdits = [];
  let error = null;
  if (includeDeleted) {
    try {
      const remaining = pullRequest?.timelineItems?.filteredCount;
      rememberV2ObservedHistoryCount(
        observedDeletedCommentEvents,
        isNonNegativeSafeInteger(remaining) &&
            isNonNegativeSafeInteger(deletedEventsSeen)
          ? deletedEventsSeen + remaining
          : null,
        "deleted-comment inventory",
        "lower bound",
      );
    } catch (caught) {
      error ??= caught;
    }
    try {
      const normalizedPage = normalizeAndRememberV2HistoryNodes(
        Array.isArray(pullRequest?.timelineItems?.nodes)
          ? pullRequest.timelineItems.nodes
          : [],
        normalizeV2DeletedCommentEvent,
        rememberV2ObservedDeletedCommentEvent,
        observedDeletedCommentEvents,
        (node) =>
          typeof node?.id === "string" && node.id.trim() !== ""
            ? node.id
            : null,
        rawEventIds,
        "deleted-comment event",
        v2DeletedCommentPartialFacts,
        true,
      );
      pageEvents = normalizedPage.normalized;
      error ??= normalizedPage.error;
    } catch (caught) {
      error ??= caught;
    }
  }
  if (includeComments) {
    try {
      const totalCount = pullRequest?.comments?.totalCount;
      const diagnosticSummaryCount = diagnosticSummaryIds instanceof Set
        ? diagnosticSummaryIds.size
        : 0;
      const adjustedCount = isNonNegativeSafeInteger(totalCount) &&
          totalCount >= diagnosticSummaryCount
        ? totalCount - diagnosticSummaryCount
        : null;
      if (diagnosticSummaryCount > 0) {
        // This adjusted page count may subtract a summary that GraphQL already
        // omitted, so it is only a lower bound; the completed inventory below
        // remains the exact fail-closed count check.
        rememberV2ObservedHistoryCountLowerBound(
          observedIssueCommentEdits,
          adjustedCount,
        );
      } else {
        rememberV2ObservedHistoryCount(
          observedIssueCommentEdits,
          totalCount,
          "issue-comment",
        );
      }
    } catch (caught) {
      error ??= caught;
    }
    try {
      const normalizedPage = normalizeAndRememberV2HistoryNodes(
        Array.isArray(pullRequest?.comments?.nodes)
          ? pullRequest.comments.nodes
          : [],
        (node) => normalizeV2IssueCommentHistoryEdit(node, diagnosticSummaryIds),
        (edit, observed) => {
          if (edit.diagnosticSummary === true) return;
          rememberV2ObservedIssueCommentEdit(edit, observed);
        },
        observedIssueCommentEdits,
        (node) => canonicalPositiveId(node?.databaseId),
        rawEditIds,
        "issue-comment",
        (node) => v2IssueCommentHistoryPartialFacts(node, diagnosticSummaryIds),
        false,
      );
      pageEdits = normalizedPage.normalized;
      error ??= normalizedPage.error;
    } catch (caught) {
      error ??= caught;
    }
  }
  return { pageEvents, pageEdits, error };
}

export function rememberV2PageIssueCommentFingerprints(edits, fingerprints, observed) {
  let error = null;
  for (const edit of edits ?? []) {
    if (edit.diagnosticSummary === true) continue;
    const fingerprint = canonicalJson(edit);
    const previous = fingerprints.get(edit.id);
    if (previous !== undefined) {
      error ??= poisonV2ObservedHistory(
        observed,
        previous === fingerprint
          ? `GitHub GraphQL issue-comment ${edit.id} appeared more than once`
          : `GitHub GraphQL issue-comment ${edit.id} changed across paginated inventory`,
      );
      continue;
    }
    fingerprints.set(edit.id, fingerprint);
    try {
      rememberV2ObservedCarrierFingerprint(
        observed,
        "graphql",
        edit.id,
        fingerprint,
      );
    } catch (caught) {
      error ??= caught;
    }
  }
  return error;
}

export function rememberV2ObservedCarrierFingerprint(
  observed,
  source,
  id,
  fingerprint,
) {
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  let fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    fingerprints = new Map();
    observed.set(V2_OBSERVED_CARRIER_FINGERPRINTS, fingerprints);
  }
  const key = `${source}:${id}`;
  const previous = fingerprints.get(key);
  if (previous !== undefined && previous !== fingerprint) {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed ${source} issue-comment ${id} changed`,
    );
  }
  fingerprints.set(key, fingerprint);
}

export function isV2PendingReviewSubmissionTransition(previous, current) {
  const terminalStates = new Set([
    "COMMENTED",
    "APPROVED",
    "CHANGES_REQUESTED",
  ]);
  return isPlainRecord(previous) &&
    isPlainRecord(current) &&
    previous.state === "PENDING" &&
    previous.submittedAtAbsent === true &&
    terminalStates.has(current.state) &&
    current.submittedAtAbsent === false &&
    isCanonicalUtcTimestamp(current.submittedAt) &&
    hasV2SamePendingReviewBinding(previous, current);
}

export function isV2PendingReviewDraftTransition(previous, current) {
  return isPlainRecord(previous) &&
    isPlainRecord(current) &&
    previous.state === "PENDING" &&
    current.state === "PENDING" &&
    previous.submittedAtAbsent === true &&
    current.submittedAtAbsent === true &&
    hasV2SamePendingReviewBinding(previous, current);
}

export function isV2AdmittedPendingReviewTransition(previous, current) {
  return isV2PendingReviewDraftTransition(previous, current) ||
    isV2PendingReviewSubmissionTransition(previous, current);
}

export function hasV2SameReviewIdentityAndProvenance(previous, current) {
  return previous.id === current.id &&
    canonicalJson(previous.author) === canonicalJson(current.author) &&
    canonicalJson(previous.appSlugs) === canonicalJson(current.appSlugs);
}

export function hasV2SamePendingReviewBinding(previous, current) {
  return hasV2SameReviewIdentityAndProvenance(previous, current) &&
    previous.commitId === current.commitId;
}

export function rememberV2ObservedReviewFingerprint(observed, id, review) {
  const current = fingerprintReview(review);
  const fingerprint = canonicalJson(current);
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  restoreV2PendingReviewAfterConfirmedDeletion(observed, id, current);
  let fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    fingerprints = new Map();
    observed.set(V2_OBSERVED_CARRIER_FINGERPRINTS, fingerprints);
  }
  const key = `review-rest:${id}`;
  const previous = fingerprints.get(key);
  if (previous !== undefined && previous !== fingerprint) {
    let parsedPrevious;
    try {
      parsedPrevious = JSON.parse(previous);
    } catch {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed review-rest issue-comment ${id} changed`,
      );
    }
    // The protected property is the provider review's immutable identity and
    // provenance. An untimestamped PENDING review is an unsubmitted draft, so
    // GitHub can update its body before submission, then add terminal state,
    // body, commit binding, and submission time together. Those monotonic
    // draft transitions are snapshot churn; every terminal value remains
    // immutable and any identity/provenance drift still fails closed.
    if (!isV2AdmittedPendingReviewTransition(parsedPrevious, current)) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed review-rest issue-comment ${id} changed`,
      );
    }
  }
  clearV2PendingReviewDeletionConfirmation(observed, id);
  fingerprints.set(key, fingerprint);
}

export function retainV2ObservedReviewFingerprints(observed, entries) {
  if (!(observed instanceof Map)) return [];
  assertV2ObservedHistoryNotPoisoned(observed);
  const current = new Map(entries ?? []);
  let fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    fingerprints = new Map();
    observed.set(V2_OBSERVED_CARRIER_FINGERPRINTS, fingerprints);
  }
  const prefix = "review-rest:";
  const missingPendingReviews = [];
  for (const key of fingerprints.keys()) {
    if (!key.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    if (!current.has(id)) {
      const previous = parseV2ObservedReviewFingerprint(
        fingerprints.get(key),
        observed,
        id,
      );
      if (previous.state === "PENDING" && previous.submittedAtAbsent === true) {
        missingPendingReviews.push({ id, fingerprint: previous });
        continue;
      }
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed review-rest issue-comment ${id} disappeared`,
      );
    }
  }
  for (const [id, review] of current) {
    rememberV2ObservedReviewFingerprint(observed, id, review);
  }
  return missingPendingReviews;
}

export function parseV2ObservedReviewFingerprint(value, observed, id) {
  try {
    const parsed = JSON.parse(value);
    if (
      !isPlainRecord(parsed) ||
      parsed.id !== String(id) ||
      typeof parsed.state !== "string" ||
      typeof parsed.submittedAtAbsent !== "boolean" ||
      !Array.isArray(parsed.appSlugs)
    ) {
      throw new Error("invalid review fingerprint");
    }
    return parsed;
  } catch {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed review-rest issue-comment ${id} has an invalid fingerprint`,
    );
  }
}

export function recordV2PendingReviewDeletionConfirmation(observed, id) {
  if (!(observed instanceof Map)) return false;
  assertV2ObservedHistoryNotPoisoned(observed);
  let confirmations = observed.get(V2_PENDING_REVIEW_DELETION_CONFIRMATIONS);
  if (!(confirmations instanceof Map)) {
    confirmations = new Map();
    observed.set(V2_PENDING_REVIEW_DELETION_CONFIRMATIONS, confirmations);
  }
  const next = (confirmations.get(String(id)) || 0) + 1;
  confirmations.set(String(id), next);
  return next >= 2;
}

export function clearV2PendingReviewDeletionConfirmation(observed, id) {
  if (!(observed instanceof Map)) return;
  const confirmations = observed.get(V2_PENDING_REVIEW_DELETION_CONFIRMATIONS);
  confirmations?.delete(String(id));
}

export function confirmV2PendingReviewDeletion(observed, id, fingerprint) {
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed pending pull-request review ${id} lost its fingerprint before deletion confirmation`,
    );
  }
  const key = `review-rest:${id}`;
  if (fingerprints.get(key) !== canonicalJson(fingerprint)) {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed pending pull-request review ${id} changed before deletion confirmation`,
    );
  }
  let deleted = observed.get(V2_CONFIRMED_DELETED_PENDING_REVIEW_FINGERPRINTS);
  if (!(deleted instanceof Map)) {
    deleted = new Map();
    observed.set(V2_CONFIRMED_DELETED_PENDING_REVIEW_FINGERPRINTS, deleted);
  }
  deleted.set(String(id), canonicalJson(fingerprint));
  fingerprints.delete(key);
  clearV2PendingReviewDeletionConfirmation(observed, id);
}

export function restoreV2PendingReviewAfterConfirmedDeletion(observed, id, current) {
  if (!(observed instanceof Map)) return;
  const deleted = observed.get(V2_CONFIRMED_DELETED_PENDING_REVIEW_FINGERPRINTS);
  if (!(deleted instanceof Map)) return;
  const previous = deleted.get(String(id));
  if (previous === undefined) return;
  const parsedPrevious = parseV2ObservedReviewFingerprint(previous, observed, id);
  if (!isV2PendingReviewDraftTransition(parsedPrevious, current)) {
    throw poisonV2ObservedHistory(
      observed,
      `Confirmed-deleted pending pull-request review ${id} reappeared with a changed binding`,
    );
  }
  deleted.delete(String(id));
}

export function retainV2ObservedCarrierFingerprints(observed, source, entries) {
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const current = new Map(entries ?? []);
  let fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    fingerprints = new Map();
    observed.set(V2_OBSERVED_CARRIER_FINGERPRINTS, fingerprints);
  }
  const prefix = `${source}:`;
  for (const [key, previous] of fingerprints) {
    if (!key.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    if (!current.has(id)) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed ${source} issue-comment ${id} disappeared`,
      );
    }
    if (current.get(id) !== previous) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed ${source} issue-comment ${id} changed`,
      );
    }
  }
  for (const [id, fingerprint] of current) {
    rememberV2ObservedCarrierFingerprint(
      observed,
      source,
      id,
      fingerprint,
    );
  }
}

export function rememberV2ObservedHistoryCount(
  observed,
  count,
  label,
  countField = "totalCount",
) {
  if (!(observed instanceof Map) || !isNonNegativeSafeInteger(count)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const previous = observed.get(V2_OBSERVED_HISTORY_COUNT_FLOOR);
  if (isNonNegativeSafeInteger(previous) && count < previous) {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed ${label} ${countField} decreased from ${previous} to ${count}`,
    );
  }
  observed.set(
    V2_OBSERVED_HISTORY_COUNT_FLOOR,
    isNonNegativeSafeInteger(previous) ? Math.max(previous, count) : count,
  );
}

export function rememberV2ObservedHistoryCountLowerBound(observed, count) {
  if (!(observed instanceof Map) || !isNonNegativeSafeInteger(count)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const previous = observed.get(V2_OBSERVED_HISTORY_COUNT_FLOOR);
  observed.set(
    V2_OBSERVED_HISTORY_COUNT_FLOOR,
    isNonNegativeSafeInteger(previous) ? Math.max(previous, count) : count,
  );
}

export function normalizeAndRememberV2HistoryNodes(
  nodes,
  normalize,
  remember,
  observed,
  rawIdentity,
  rawIdentitiesSeen,
  identityLabel,
  partialFacts,
  poisonValidDuplicates,
) {
  const normalized = [];
  let firstError = null;
  for (const node of nodes) {
    const identity = rawIdentity?.(node) ?? null;
    const previousIdentityState = identity === null
      ? undefined
      : rawIdentitiesSeen?.get(identity);
    let value;
    try {
      value = normalize(node);
      normalized.push(value);
    } catch (error) {
      const message = error?.message || String(error);
      if (identity !== null) {
        rememberV2ObservedHistoryRawIdentity(observed, identity);
        rawIdentitiesSeen?.set(identity, "malformed");
        if (previousIdentityState !== undefined) {
          const duplicateError = poisonV2ObservedHistory(
            observed,
            `GitHub GraphQL ${identityLabel} ${identity} appeared more than once`,
          );
          firstError ??= duplicateError;
        } else {
          try {
            rememberV2ObservedHistoryPartialFacts(
              observed,
              identity,
              partialFacts?.(node),
              identityLabel,
            );
          } catch (caught) {
            firstError ??= caught;
          }
        }
      }
      firstError ??= new V2RuntimeFailure(message, {
        recoveryCode: "wait_then_reconcile",
      });
      continue;
    }
    if (identity !== null) {
      rawIdentitiesSeen?.set(identity, "valid");
      if (
        previousIdentityState !== undefined &&
        (poisonValidDuplicates || previousIdentityState === "malformed")
      ) {
        const duplicateError = poisonV2ObservedHistory(
          observed,
          `GitHub GraphQL ${identityLabel} ${identity} appeared more than once`,
        );
        firstError ??= duplicateError;
      } else if (previousIdentityState === undefined) {
        try {
          rememberV2ObservedHistoryPartialFacts(
            observed,
            identity,
            partialFacts?.(node),
            identityLabel,
          );
        } catch (caught) {
          firstError ??= caught;
        }
      }
    }
    try {
      remember(value, observed);
    } catch (error) {
      firstError ??= error;
    }
  }
  return { normalized, error: firstError };
}

export function rememberV2ObservedHistoryRawIdentity(observed, identity) {
  if (!(observed instanceof Map)) return;
  let identities = observed.get(V2_OBSERVED_HISTORY_RAW_IDENTITIES);
  if (!(identities instanceof Set)) {
    identities = new Set();
    observed.set(V2_OBSERVED_HISTORY_RAW_IDENTITIES, identities);
  }
  identities.add(identity);
}

export function rememberV2ObservedHistoryPartialFacts(
  observed,
  identity,
  facts,
  identityLabel,
) {
  if (!(observed instanceof Map) || !isPlainRecord(facts)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  let identities = observed.get(V2_OBSERVED_HISTORY_PARTIAL_FACTS);
  if (!(identities instanceof Map)) {
    identities = new Map();
    observed.set(V2_OBSERVED_HISTORY_PARTIAL_FACTS, identities);
  }
  let remembered = identities.get(identity);
  if (!(remembered instanceof Map)) {
    remembered = new Map();
    identities.set(identity, remembered);
  }
  for (const [field, value] of Object.entries(facts)) {
    const fingerprint = canonicalJson(value);
    const previous = remembered.get(field);
    if (previous !== undefined && previous !== fingerprint) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed ${identityLabel} ${identity} ${field} changed`,
      );
    }
    remembered.set(field, fingerprint);
  }
}

export function v2IssueCommentPartialFacts(value) {
  if (!isPlainRecord(value)) return {};
  const facts = {};
  if (typeof value.body === "string") facts.body = value.body;
  if (isCanonicalUtcTimestamp(value.createdAt)) facts.createdAt = value.createdAt;
  if (isCanonicalUtcTimestamp(value.updatedAt)) facts.updatedAt = value.updatedAt;
  if (
    Object.prototype.hasOwnProperty.call(value, "lastEditedAt") &&
    (value.lastEditedAt === null || isCanonicalUtcTimestamp(value.lastEditedAt))
  ) {
    facts.lastEditedAt = value.lastEditedAt;
  }
  return facts;
}

export function v2IssueCommentHistoryPartialFacts(value, diagnosticSummaryIds) {
  const id = canonicalPositiveId(value?.databaseId);
  return id && diagnosticSummaryIds?.has(id) &&
      hasV2OfficialSummaryMarkerBody(value?.body)
    ? {}
    : v2IssueCommentPartialFacts(value);
}

export function v2DeletedCommentPartialFacts(value) {
  if (!isPlainRecord(value)) return {};
  const facts = {};
  if (typeof value.__typename === "string" && value.__typename.trim() !== "") {
    facts.typename = value.__typename;
  }
  if (isCanonicalUtcTimestamp(value.createdAt)) facts.createdAt = value.createdAt;
  for (const field of ["actor", "deletedCommentAuthor"]) {
    const actor = v2DeletedCommentActorPartialFact(value[field]);
    if (actor !== undefined) facts[field] = actor;
  }
  return facts;
}

export function v2DeletedCommentActorPartialFact(actor) {
  if (actor === null) return null;
  if (
    !isPlainRecord(actor) ||
    typeof actor.__typename !== "string" ||
    actor.__typename.trim() === "" ||
    typeof actor.login !== "string" ||
    actor.login.trim() === ""
  ) {
    return undefined;
  }
  return { typename: actor.__typename, login: actor.login };
}

export function retainV2ObservedHistoryRawIdentities(
  observed,
  currentIdentities,
  identityLabel,
) {
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const identities = observed.get(V2_OBSERVED_HISTORY_RAW_IDENTITIES);
  if (!(identities instanceof Set)) return;
  const current = new Set(currentIdentities ?? []);
  for (const identity of identities) {
    if (!current.has(identity)) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed ${identityLabel} raw identity ${identity} disappeared`,
      );
    }
  }
}

export function isValidV2GraphQlPageInfo(pageInfo, nodeCount) {
  return isPlainRecord(pageInfo) &&
    typeof pageInfo.hasNextPage === "boolean" &&
    (
      pageInfo.endCursor === null ||
      (typeof pageInfo.endCursor === "string" && pageInfo.endCursor.trim() !== "")
    ) &&
    !(pageInfo.hasNextPage && nodeCount === 0) &&
    !(pageInfo.hasNextPage && pageInfo.endCursor === null);
}

export function retainV2ObservedDeletedCommentEvents(events, observedEvents) {
  if (!(observedEvents instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observedEvents);
  const current = new Map((events ?? []).map((event) => [
    event.id,
    canonicalJson(event),
  ]));
  for (const [id, fingerprint] of observedEvents) {
    if (typeof id === "symbol") continue;
    if (!current.has(id)) {
      throw new V2RuntimeFailure(
        `Previously observed deleted-comment event ${id} disappeared from later inventory`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    if (current.get(id) !== fingerprint) {
      throw poisonV2ObservedHistory(
        observedEvents,
        `Previously observed deleted-comment event ${id} changed in later inventory`,
      );
    }
  }
  for (const [id, fingerprint] of current) {
    observedEvents.set(id, fingerprint);
  }
}

export function rememberV2ObservedDeletedCommentEvent(event, observedEvents) {
  if (!(observedEvents instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observedEvents);
  const fingerprint = canonicalJson(event);
  const previous = observedEvents.get(event.id);
  if (previous !== undefined && previous !== fingerprint) {
    throw poisonV2ObservedHistory(
      observedEvents,
      `Previously observed deleted-comment event ${event.id} changed in later inventory`,
    );
  }
  observedEvents.set(event.id, fingerprint);
}

export function retainV2ObservedIssueCommentEdits(edits, observedEdits) {
  if (!(observedEdits instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observedEdits);
  const current = new Map((edits ?? []).map((edit) => [edit.id, edit]));
  for (const [id] of observedEdits) {
    if (typeof id === "symbol") continue;
    const edit = current.get(id);
    if (!edit || v2IssueCommentEditProof(edit) === null) {
      throw new V2RuntimeFailure(
        `Previously observed edit metadata for issue comment ${id} disappeared`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    rememberV2ObservedIssueCommentEdit(edit, observedEdits);
  }
  for (const edit of edits ?? []) {
    rememberV2ObservedIssueCommentEdit(edit, observedEdits);
  }
}

export function rememberV2ObservedIssueCommentEdit(edit, observedEdits) {
  if (!(observedEdits instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observedEdits);
  const proof = v2IssueCommentEditProof(edit);
  const previous = observedEdits.get(edit.id);
  if (previous === undefined) {
    if (proof !== null) observedEdits.set(edit.id, proof);
    return;
  }
  if (
    proof === null ||
    proof.createdAt !== previous.createdAt ||
    Date.parse(proof.updatedAt) < Date.parse(previous.updatedAt) ||
    (
      previous.lastEditedAt !== null &&
      (
        proof.lastEditedAt === null ||
        Date.parse(proof.lastEditedAt) < Date.parse(previous.lastEditedAt)
      )
    )
  ) {
    throw poisonV2ObservedHistory(
      observedEdits,
      `Previously observed edit metadata for issue comment ${edit.id} moved backwards`,
    );
  }
  observedEdits.set(edit.id, proof);
}

export function v2IssueCommentEditProof(edit) {
  const editedAt = isCanonicalUtcTimestamp(edit?.lastEditedAt)
    ? edit.lastEditedAt
    : null;
  if (
    !isCanonicalUtcTimestamp(edit?.createdAt) ||
    !isCanonicalUtcTimestamp(edit?.updatedAt) ||
    (editedAt === null && Date.parse(edit.updatedAt) <= Date.parse(edit.createdAt))
  ) {
    return null;
  }
  return {
    createdAt: edit.createdAt,
    updatedAt: edit.updatedAt,
    lastEditedAt: editedAt,
  };
}

export function assertV2ObservedHistoryNotPoisoned(observed) {
  if (!(observed instanceof Map)) return;
  const message = observed.get(V2_OBSERVED_HISTORY_POISON);
  if (typeof message === "string") {
    throw new V2RuntimeFailure(message, { recoveryCode: "wait_then_reconcile" });
  }
}

export function poisonV2ObservedHistory(observed, message) {
  if (observed instanceof Map) {
    observed.set(
      V2_OBSERVED_HISTORY_POISON,
      observed.get(V2_OBSERVED_HISTORY_POISON) || message,
    );
  }
  return new V2RuntimeFailure(message, { recoveryCode: "wait_then_reconcile" });
}

export function normalizeV2DeletedCommentEvent(value) {
  // GitHub omits the deleted comment id, body, App provenance, and marker;
  // preserve the event as unknown rather than waiving it as a summary.
  if (
    !isPlainRecord(value) ||
    value.__typename !== "CommentDeletedEvent" ||
    typeof value.id !== "string" ||
    value.id.trim() === "" ||
    !isCanonicalUtcTimestamp(value.createdAt)
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL deleted-comment event was incomplete or inconsistent",
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  return {
    typename: value.__typename,
    id: value.id,
    createdAt: value.createdAt,
    actor: normalizeV2DeletedCommentActor(value.actor, "actor"),
    deletedCommentAuthor: normalizeV2DeletedCommentActor(
      value.deletedCommentAuthor,
      "deleted comment author",
    ),
  };
}

export function normalizeV2IssueCommentEdit(value) {
  const id = canonicalPositiveId(value?.databaseId);
  if (
    !isPlainRecord(value) ||
    !id ||
    typeof value.body !== "string" ||
    !isCanonicalUtcTimestamp(value.createdAt) ||
    !isCanonicalUtcTimestamp(value.updatedAt) ||
    !(
      value.lastEditedAt === null ||
      isCanonicalUtcTimestamp(value.lastEditedAt)
    ) ||
    Date.parse(value.updatedAt) < Date.parse(value.createdAt) ||
    (
      value.lastEditedAt !== null &&
      (
        Date.parse(value.lastEditedAt) < Date.parse(value.createdAt) ||
        Date.parse(value.lastEditedAt) > Date.parse(value.updatedAt)
      )
    )
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL issue-comment edit metadata was incomplete or inconsistent",
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  return {
    id,
    body: value.body,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    lastEditedAt: value.lastEditedAt,
  };
}

export function normalizeV2IssueCommentHistoryEdit(value, diagnosticSummaryIds) {
  const id = canonicalPositiveId(value?.databaseId);
  if (
    id &&
    diagnosticSummaryIds?.has(id) &&
    hasV2OfficialSummaryMarkerBody(value?.body)
  ) {
    return { id, diagnosticSummary: true };
  }
  return normalizeV2IssueCommentEdit(value);
}

export function attachV2IssueCommentEditMetadata(
  issueComments,
  edits,
  observedIssueCommentEdits = null,
  diagnosticSummaryIds = new Set(),
) {
  if (!Array.isArray(issueComments) || !Array.isArray(edits)) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      "REST and GraphQL issue-comment inventories were incomplete",
    );
  }
  const editsById = new Map(edits.map((edit) => [edit.id, edit]));
  if (editsById.size !== edits.length) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      "GitHub GraphQL issue-comment inventory contained duplicate ids",
    );
  }
  const commentIds = new Set();
  const commentsById = new Map();
  for (const comment of issueComments) {
    const id = canonicalPositiveId(comment?.id);
    if (!id || commentIds.has(id)) {
      throw poisonV2ObservedHistory(
        observedIssueCommentEdits,
        `REST issue-comment inventory contained duplicate or invalid id ${id || "unknown"}`,
      );
    }
    commentIds.add(id);
    commentsById.set(id, comment);
    const diagnosticSummary = isV2KnownOfficialSummary(comment);
    if (id && !diagnosticSummary) {
      rememberV2ObservedCarrierFingerprint(
        observedIssueCommentEdits,
        "rest",
        id,
        canonicalJson(fingerprintIssueComment(comment)),
      );
    }
    const edit = id ? editsById.get(id) : null;
    if (diagnosticSummary && (!edit || edit.diagnosticSummary === true)) continue;
    if (
      !edit ||
      edit.body !== comment.body ||
      Math.floor(Date.parse(edit.createdAt) / 1_000) !==
        Math.floor(Date.parse(comment.created_at) / 1_000) ||
      Math.floor(Date.parse(edit.updatedAt) / 1_000) !==
        Math.floor(Date.parse(comment.updated_at) / 1_000)
    ) {
      throw poisonV2ObservedHistory(
        observedIssueCommentEdits,
        `REST and GraphQL issue-comment metadata did not match for ${id || "unknown"}`,
      );
    }
    comment._v2LastEditedAt = edit.lastEditedAt;
    comment._v2GraphQlUpdatedAt = edit.updatedAt;
  }
  const unmatchedHistoryIds = [...editsById.keys()]
    .filter((id) => !commentIds.has(id));
  if (unmatchedHistoryIds.some((id) =>
    editsById.get(id)?.diagnosticSummary !== true
  )) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      "REST and GraphQL issue-comment inventories have different id sets",
    );
  }
  const unmatchedRestIds = [...commentIds]
    .filter((id) => !editsById.has(id));
  if (unmatchedRestIds.some((id) =>
    !isV2OfficialPullRequestReviewSummary(commentsById.get(id))
  )) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      "REST and GraphQL issue-comment inventories have different id sets",
    );
  }
}

export function normalizeV2DeletedCommentActor(actor, label) {
  if (actor === null) return null;
  if (
    !isPlainRecord(actor) ||
    typeof actor.__typename !== "string" ||
    actor.__typename.trim() === "" ||
    typeof actor.login !== "string" ||
    actor.login.trim() === ""
  ) {
    throw new V2RuntimeFailure(
      `GitHub GraphQL deleted-comment ${label} was incomplete or inconsistent`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  return { typename: actor.__typename, login: actor.login };
}

export function v2DeletedCommentBoundary(event) {
  return {
    comment: null,
    binding: null,
    id: `deleted:${event.id}`,
    revisionMs: Date.parse(event.createdAt),
    revisionAt: event.createdAt,
    headBound: false,
    permission: "physical-only",
    authorized: false,
    physicalOnlyReason: "deleted-comment-unknown-history",
  };
}

export function inspectV2BaseEpochConnection(connection, observedBaseEpoch) {
  const latched = latchV2VisibleBaseEpoch(connection, observedBaseEpoch);
  if (
    !isPlainRecord(connection) ||
    !isNonNegativeSafeInteger(connection.filteredCount) ||
    !isNonNegativeSafeInteger(connection.pageCount) ||
    !Array.isArray(connection.nodes) ||
    connection.nodes.length > 1 ||
    connection.pageCount !== connection.nodes.length ||
    connection.nodes.length > connection.filteredCount ||
    (connection.filteredCount === 0) !== (connection.nodes.length === 0)
  ) {
    return {
      value: null,
      nodeCount: Array.isArray(connection?.nodes) ? connection.nodes.length : 0,
      error: latched.error ?? new V2RuntimeFailure(
        "GitHub GraphQL base-epoch connection was incomplete or inconsistent",
        { recoveryCode: "wait_then_reconcile" },
      ),
    };
  }
  return {
    value: {
      filteredCount: connection.filteredCount,
      event: latched.eventAvailable ? latched.event : null,
    },
    nodeCount: connection.nodes.length,
    error: latched.error,
  };
}

export function latchV2VisibleBaseEpoch(connection, observedBaseEpoch) {
  const filteredCount = isNonNegativeSafeInteger(connection?.filteredCount)
    ? connection.filteredCount
    : null;
  let event;
  let eventAvailable = false;
  let error = null;
  if (Array.isArray(connection?.nodes)) {
    if (connection.nodes.length === 0 && filteredCount === 0) {
      event = null;
      eventAvailable = true;
    } else if (connection.nodes.length === 1) {
      try {
        event = normalizeV2BaseEpochEvent(connection.nodes[0]);
        eventAvailable = true;
      } catch (caught) {
        error = caught;
      }
    }
  }
  try {
    const observationError = rememberV2ObservedBaseEpoch(
      observedBaseEpoch,
      filteredCount,
      eventAvailable ? event : undefined,
    );
    error ??= observationError;
  } catch (caught) {
    error ??= caught;
  }
  return { event, eventAvailable, error };
}

export function rememberV2ObservedBaseEpoch(observed, filteredCount, event) {
  if (!(observed instanceof Map)) return null;
  assertV2ObservedHistoryNotPoisoned(observed);
  let error = null;
  if (isNonNegativeSafeInteger(filteredCount)) {
    const previousCount = observed.get(V2_OBSERVED_BASE_EPOCH_COUNT_FLOOR);
    if (
      isNonNegativeSafeInteger(previousCount) &&
      filteredCount < previousCount
    ) {
      error = new V2RuntimeFailure(
        `Previously observed base-epoch filteredCount decreased from ` +
          `${previousCount} to ${filteredCount}`,
        { recoveryCode: "wait_then_reconcile" },
      );
    } else {
      observed.set(
        V2_OBSERVED_BASE_EPOCH_COUNT_FLOOR,
        isNonNegativeSafeInteger(previousCount)
          ? Math.max(previousCount, filteredCount)
          : filteredCount,
      );
    }
  }
  if (event === undefined) return error;
  const previous = observed.get(V2_OBSERVED_BASE_EPOCH_LATEST);
  if (event === null) {
    if (isPlainRecord(previous)) {
      error ??= new V2RuntimeFailure(
        `Previously observed base-epoch event ${previous.event.id} ` +
          "disappeared from the latest-event inventory",
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    return error;
  }
  const fingerprint = canonicalJson(event);
  if (!isPlainRecord(previous)) {
    observed.set(V2_OBSERVED_BASE_EPOCH_LATEST, { event, fingerprint });
    return error;
  }
  if (event.id === previous.event.id) {
    if (fingerprint !== previous.fingerprint) {
      return poisonV2ObservedHistory(
        observed,
        `Previously observed base-epoch event ${event.id} changed`,
      );
    }
    return error;
  }
  const order = Date.parse(event.createdAt) - Date.parse(previous.event.createdAt);
  if (order > 0) {
    observed.set(V2_OBSERVED_BASE_EPOCH_LATEST, { event, fingerprint });
    return error;
  }
  if (order === 0) {
    return poisonV2ObservedHistory(
      observed,
      `Base-epoch events ${previous.event.id} and ${event.id} have ambiguous ordering`,
    );
  }
  error ??= new V2RuntimeFailure(
    `Latest base-epoch event moved backwards from ${previous.event.id} ` +
      `to ${event.id}`,
    { recoveryCode: "wait_then_reconcile" },
  );
  return error;
}

export function normalizeV2BaseEpochEvent(value) {
  if (
    !isPlainRecord(value) ||
    typeof value.id !== "string" ||
    value.id.trim() === "" ||
    !isCanonicalUtcTimestamp(value.createdAt)
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL base-epoch event was incomplete or inconsistent",
    );
  }
  const actor = normalizeV2BaseEpochActor(value.actor);
  if (value.__typename === "BaseRefChangedEvent") {
    if (
      typeof value.previousRefName !== "string" ||
      value.previousRefName.trim() === "" ||
      typeof value.currentRefName !== "string" ||
      value.currentRefName.trim() === ""
    ) {
      throw new V2RuntimeFailure(
        "GitHub GraphQL base-ref-change event was incomplete or inconsistent",
      );
    }
    return {
      typename: value.__typename,
      id: value.id,
      createdAt: value.createdAt,
      previousRefName: value.previousRefName,
      currentRefName: value.currentRefName,
      actor,
    };
  }
  if (value.__typename === "BaseRefForcePushedEvent") {
    const beforeSha = normalizeV2OptionalGraphQlCommit(value.beforeCommit, "before");
    const afterSha = normalizeV2OptionalGraphQlCommit(value.afterCommit, "after");
    const refName = value.ref === null
      ? null
      : isPlainRecord(value.ref) &&
          typeof value.ref.name === "string" &&
          value.ref.name.trim() !== ""
        ? value.ref.name
        : undefined;
    if (refName === undefined) {
      throw new V2RuntimeFailure(
        "GitHub GraphQL base-ref-force-push ref was incomplete or inconsistent",
      );
    }
    return {
      typename: value.__typename,
      id: value.id,
      createdAt: value.createdAt,
      beforeSha,
      afterSha,
      refName,
      actor,
    };
  }
  throw new V2RuntimeFailure(
    "GitHub GraphQL base-epoch response returned an unexpected timeline event",
  );
}

export function normalizeV2BaseEpochActor(actor) {
  if (actor === null) return null;
  if (
    !isPlainRecord(actor) ||
    typeof actor.__typename !== "string" ||
    actor.__typename.trim() === "" ||
    typeof actor.login !== "string" ||
    actor.login.trim() === ""
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL base-epoch actor was incomplete or inconsistent",
    );
  }
  return { typename: actor.__typename, login: actor.login };
}

export function normalizeV2OptionalGraphQlCommit(commit, position) {
  if (commit === null) return null;
  const oid = String(commit?.oid || "");
  if (!isPlainRecord(commit) || !FULL_SHA.test(oid) || oid !== oid.toLowerCase()) {
    throw new V2RuntimeFailure(
      `GitHub GraphQL base-ref-force-push ${position} commit was incomplete or inconsistent`,
    );
  }
  return oid;
}


export function rememberV2OfficialSummaryIds(observed, comments) {
  const summaryIds = observed instanceof Map
    ? observed.get(V2_OBSERVED_DIAGNOSTIC_SUMMARY_IDS)
    : null;
  const knownIds = summaryIds instanceof Set ? summaryIds : new Set();
  if (observed instanceof Map && !(summaryIds instanceof Set)) {
    observed.set(V2_OBSERVED_DIAGNOSTIC_SUMMARY_IDS, knownIds);
  }
  for (const comment of comments ?? []) {
    if (!isV2OfficialPullRequestReviewSummary(comment)) continue;
    const id = canonicalPositiveId(comment?.id);
    if (id) knownIds.add(id);
  }
  return new Set(knownIds);
}

export function currentV2OfficialSummaryIds(
  comments,
  previouslyObservedIds,
  observedIssueCommentEdits = null,
) {
  const currentIds = new Set();
  const commentsById = new Map(
    (comments ?? [])
      .map((comment) => [canonicalPositiveId(comment?.id), comment])
      .filter(([id]) => id),
  );
  for (const id of previouslyObservedIds ?? []) {
    const current = commentsById.get(id);
    if (current && !isV2OfficialPullRequestReviewSummary(current)) {
      previouslyObservedIds.delete(id);
      const observedIds = observedIssueCommentEdits instanceof Map
        ? observedIssueCommentEdits.get(V2_OBSERVED_DIAGNOSTIC_SUMMARY_IDS)
        : null;
      if (observedIds instanceof Set) observedIds.delete(id);
      continue;
    }
    if (!current || isV2OfficialPullRequestReviewSummary(current)) currentIds.add(id);
  }
  for (const comment of comments ?? []) {
    const id = canonicalPositiveId(comment?.id);
    if (
      id &&
      isV2OfficialPullRequestReviewSummary(comment)
    ) {
      currentIds.add(id);
    }
  }
  return currentIds;
}

