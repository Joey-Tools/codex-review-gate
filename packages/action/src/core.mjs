import {
  CODE_REVIEW_INLINE_PARENT_TEMPLATE,
  CODEX_REVIEW_RECEIPT_ENVELOPE_V1,
  SECURITY_REVIEW_INLINE_PARENT_TEMPLATE,
  isCodexSecurityReviewBody,
  matchClosedInlineParentReviewTemplate,
  matchSecurityReviewCleanCommentTemplate,
  normalizeCodexCommentBody,
  officialIssueCommentCleanDisclosureHasClosedGrammar,
  projectCodexBodyForGrammar,
  projectCodexTemplateBody,
  skipBlankLines,
} from "./codex-templates.mjs";

export { isCodexSecurityReviewBody, projectCodexBodyForGrammar };

export const OFFICIAL_CODEX_APP_SLUG = "chatgpt-codex-connector";
export const V2_OFFICIAL_CODEX_BOT_LOGIN =
  "chatgpt-codex-connector[bot]";
export const CODEX_CLEAN_COMMENT_LEAD = "Codex Review: Didn't find any major issues.";
export const CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE =
  "codex-v2-hashless-clean-closed-grammar-v1";
const CODEX_PROVIDER_SERVICE_FAILURE_LEAD =
  "Codex Review: Something went wrong. Try again later by commenting “@codex review”.";
const MAX_CODEX_TERMINAL_HEADING_CODE_UNITS = 512;
const MAX_CODEX_TERMINAL_HEADING_GRAPHEMES = 64;
const MAX_CODEX_CLEAN_TAGLINE_CODE_UNITS = 160;
const MAX_CODEX_CLEAN_EMOJI_TAGLINE_GRAPHEMES = 8;
const CODEX_CLEAN_ISSUE_COMMENT_PARSE_PROFILE = "top-level-clean-issue-comment-v2";
const CODEX_CLEAN_ISSUE_COMMENT_DISCLOSURE_PROFILE = "official-codex-disclosure-v1";
const EMOJI_GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});
const EMOJI_KEYCAP_GRAPHEME = /^[#*0-9]\uFE0F?\u20E3$/u;
const EMOJI_FLAG_GRAPHEME = /^\p{Regional_Indicator}{2}$/u;
const EMOJI_PRESENTATION_SIGNAL = /[\p{Extended_Pictographic}\p{Emoji_Presentation}]/u;
const EMOJI_WITH_VARIATION_SELECTOR = /^(?=[\s\S]*\p{Emoji})(?=[\s\S]*\uFE0F)/u;
const EMOJI_RGI_GRAPHEME = /^\p{RGI_Emoji}$/v;
const UNKNOWN_TERMINAL_DECORATOR =
  /^[^\s]+[ \t]+Codex Review\b/iu;
const CODEX_ISSUE_COMMENT_PROGRESS =
  /^Codex Review[ \t]+(?:still[ \t]+)?in[ \t]+progress(?:\.|:[ \t]*[^\r\n]{1,160})?$/iu;
const STRICT_UTC_TIMESTAMP =
  /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,3}))?Z$/;
const CODEX_CLEAN_TAGLINE_STEMS = new Set([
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
]);
const CODEX_CLEAN_TAGLINE_SHORTCODES = new Set([
  ":rocket:",
  ":tada:",
  ":+1:",
]);

export const DEFAULT_CODEX_BOT_LOGINS = new Set([
  "chatgpt-codex-connector",
  "chatgpt-codex-connector[bot]",
]);

export function isCodexBot(login, botLogins = DEFAULT_CODEX_BOT_LOGINS) {
  return botLogins.has(login || "");
}

export function isFullCommitSha(value) {
  return /^[0-9a-f]{40}$/i.test(String(value || ""));
}

export function isTrustedCodexRestUser(user, botLogins = DEFAULT_CODEX_BOT_LOGINS) {
  return isCodexBot(user?.login, botLogins) && user?.type === "Bot";
}

/**
 * Exact v2 provider identity. The one-argument form is for REST records that
 * carry no App (reactions); the two-argument form requires the relevant App.
 * Legacy callers intentionally retain their configurable login set.
 */
export function isExactV2CodexProviderIdentity(user, ...relevantApp) {
  if (
    user?.login !== V2_OFFICIAL_CODEX_BOT_LOGIN ||
    user?.type !== "Bot"
  ) {
    return false;
  }
  return relevantApp.length === 0 ||
    (relevantApp.length === 1 && isExactV2CodexProviderApp(relevantApp[0]));
}

export function isExactV2CodexProviderApp(app) {
  return app?.slug === OFFICIAL_CODEX_APP_SLUG;
}

export function parseCodexIssueCommentTerminalHeading(body) {
  const normalized = normalizeCodexCommentBody(body);
  const headingWindow = normalized.slice(0, MAX_CODEX_TERMINAL_HEADING_CODE_UNITS + 1);
  const newlineIndex = headingWindow.indexOf("\n");
  const lineWasTruncated =
    newlineIndex < 0 && headingWindow.length > MAX_CODEX_TERMINAL_HEADING_CODE_UNITS;
  const firstLine = headingWindow.slice(
    0,
    newlineIndex >= 0
      ? newlineIndex
      : MAX_CODEX_TERMINAL_HEADING_CODE_UNITS,
  );
  const markdownHeading = /^(?:#{1,6})[ \t]+/u.exec(firstLine);
  const withoutMarkdownHeading = markdownHeading
    ? firstLine.slice(markdownHeading[0].length)
    : firstLine;
  const emojiPrefix = stripLeadingEmojiGraphemes(withoutMarkdownHeading);
  const heading = emojiPrefix.remainder;
  if (!/^Codex Review\b/iu.test(heading)) {
    return {
      terminalLooking:
        emojiPrefix.overflow ||
        (lineWasTruncated && emojiPrefix.sawEmoji) ||
        (lineWasTruncated && Boolean(markdownHeading)) ||
        UNKNOWN_TERMINAL_DECORATOR.test(withoutMarkdownHeading),
      progress: false,
    };
  }

  return {
    terminalLooking: true,
    progress:
      !lineWasTruncated &&
      newlineIndex < 0 &&
      CODEX_ISSUE_COMMENT_PROGRESS.test(heading),
  };
}

function stripLeadingEmojiGraphemes(value) {
  let cursor = 0;
  let graphemeCount = 0;
  let sawEmoji = false;
  let sawSeparatorAfterEmoji = false;
  let overflow = false;

  for (const { segment, index } of EMOJI_GRAPHEME_SEGMENTER.segment(value)) {
    if (index !== cursor) {
      break;
    }
    if (graphemeCount >= MAX_CODEX_TERMINAL_HEADING_GRAPHEMES) {
      overflow = sawEmoji;
      break;
    }
    graphemeCount += 1;

    if (isEmojiGrapheme(segment)) {
      sawEmoji = true;
      sawSeparatorAfterEmoji = false;
      cursor += segment.length;
      continue;
    }
    if (sawEmoji && /^[ \t]+$/u.test(segment)) {
      sawSeparatorAfterEmoji = true;
      cursor += segment.length;
      continue;
    }
    break;
  }

  return {
    remainder:
      sawEmoji && sawSeparatorAfterEmoji
        ? value.slice(cursor)
        : value,
    sawEmoji,
    overflow,
  };
}

function isEmojiGrapheme(value) {
  return (
    EMOJI_KEYCAP_GRAPHEME.test(value) ||
    EMOJI_FLAG_GRAPHEME.test(value) ||
    EMOJI_PRESENTATION_SIGNAL.test(value) ||
    EMOJI_WITH_VARIATION_SELECTOR.test(value)
  );
}

export function parseCodexIssueCommentArtifact(
  comment,
  {
    owner = "",
    repo = "",
    botLogins = DEFAULT_CODEX_BOT_LOGINS,
    allowShortCommitRefs = false,
    classifyV2HashlessCleanRecovery = false,
    allowKnownServiceFailure = false,
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
  } = {},
) {
  const { body } = projectCodexTemplateBody(comment?.body, {
    allowKnownReceiptEnvelope,
    allowBoundaryComments,
  });
  const terminalHeading = parseCodexIssueCommentTerminalHeading(body);
  if (!terminalHeading.terminalLooking || !isCodexBot(comment?.user?.login, botLogins)) {
    return null;
  }

  const base = providerArtifactIdentity(comment, "issue-comment");
  if (base.kind === "malformed") {
    return base;
  }
  if (!isTrustedCodexRestUser(comment.user, botLogins)) {
    return {
      ...base,
      kind: "malformed",
      reason: "configured Codex issue-comment author is not a Bot",
    };
  }

  if (
    DEFAULT_CODEX_BOT_LOGINS.has(comment.user.login) &&
    comment.performed_via_github_app?.slug !== OFFICIAL_CODEX_APP_SLUG
  ) {
    return {
      ...base,
      kind: "malformed",
      reason: `official Codex issue comment is not bound to ${OFFICIAL_CODEX_APP_SLUG}`,
    };
  }

  if (terminalHeading.progress) {
    if (base.orderingError) {
      return {
        ...base,
        kind: "malformed",
        reason: base.orderingError,
      };
    }
    return {
      ...base,
      kind: "pending",
      pendingKind: "progress",
      auditOnly: true,
      reason: "Codex review is in progress",
    };
  }

  if (body.startsWith(CODEX_CLEAN_COMMENT_LEAD)) {
    if (cleanBodyContainsFindingSignals(body)) {
      return {
        ...base,
        kind: "malformed",
        reason: "clean Codex issue comment contains finding-formatted content",
        parseDiagnostics: cleanIssueCommentParseDiagnostics("finding-signal", "finding_signal"),
      };
    }
    const parsed = parseTopLevelCleanIssueCommentBody(body, allowShortCommitRefs, {
      classifyV2HashlessCleanRecovery:
        classifyV2HashlessCleanRecovery === true &&
        base.edited !== true &&
        !base.orderingError,
    });
    if (!parsed.ok) {
      return {
        ...base,
        kind: "malformed",
        reason: parsed.reason,
        parseDiagnostics: cleanIssueCommentParseDiagnostics(
          parsed.stage,
          parsed.reasonCode,
          parsed.commitRefLength === undefined
            ? {}
            : { commitRefLength: parsed.commitRefLength },
        ),
        ...(parsed.recoveryProvenance
          ? { recoveryProvenance: parsed.recoveryProvenance }
          : {}),
      };
    }
    return {
      ...base,
      kind: "clean",
      commitRef: parsed.commitRef,
      parseDiagnostics: cleanIssueCommentParseDiagnostics("complete", "accepted", {
        ...(parsed.disclosurePresent
          ? { disclosureProfile: CODEX_CLEAN_ISSUE_COMMENT_DISCLOSURE_PROFILE }
          : {}),
        commitRefLength: parsed.commitRef.length,
      }),
    };
  }

  if (body.startsWith("### 💡 Codex Review")) {
    const parsed = parseExactRepositoryBlobFindings(body, owner, repo);
    if (parsed.error) {
      return {
        ...base,
        kind: "malformed",
        reason: parsed.error,
      };
    }
    return {
      ...base,
      kind: "finding",
      headSha: parsed.headSha,
      samples: parsed.samples,
      findingCount: parsed.findingCount,
    };
  }

  if (
    allowKnownServiceFailure === true &&
    isExactV2CodexProviderIdentity(
      comment.user,
      comment.performed_via_github_app,
    ) &&
    codexProviderServiceFailureBodyHasClosedGrammar(body)
  ) {
    return {
      ...base,
      kind: "provider-failure",
      reason: "recognized Codex provider service failure",
    };
  }

  return {
    ...base,
    kind: "malformed",
    reason: "unrecognized Codex terminal issue-comment format",
  };
}

export function parseCodexReviewArtifact(
  review,
  {
    owner = "",
    repo = "",
    botLogins = DEFAULT_CODEX_BOT_LOGINS,
    allowShortCommitRefs = false,
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
  } = {},
) {
  const { body } = projectCodexTemplateBody(review?.body, {
    allowKnownReceiptEnvelope,
    allowBoundaryComments,
    preserveRawTrimWithoutEnvelope: true,
  });
  const terminalLooking =
    new Set(["APPROVED", "COMMENTED", "CHANGES_REQUESTED"]).has(review?.state) ||
    body.startsWith("### 💡 Codex Review");
  if (!terminalLooking || !isCodexBot(review?.user?.login, botLogins)) {
    return null;
  }

  const base = providerArtifactIdentity(
    {
      ...review,
      created_at: review.submitted_at || review.created_at,
      html_url: review.html_url,
    },
    "pull-request-review",
  );
  if (base.kind === "malformed") {
    return base;
  }
  if (!isTrustedCodexRestUser(review.user, botLogins)) {
    return {
      ...base,
      kind: "malformed",
      reason: "configured Codex review author is not a Bot",
    };
  }
  if (!isFullCommitSha(review.commit_id)) {
    return {
      ...base,
      kind: "malformed",
      reason: "Codex review is not bound to a full commit SHA",
    };
  }

  if (body.startsWith("### 💡 Codex Review")) {
    const parsed = parseExactRepositoryBlobFindings(body, owner, repo);
    if (parsed.error) {
      return {
        ...base,
        kind: "malformed",
        reason: parsed.error,
      };
    }
    if (parsed.headSha !== review.commit_id.toLowerCase()) {
      return {
        ...base,
        kind: "malformed",
        reason: "Codex review finding links conflict with the parent review commit",
      };
    }
    return {
      ...base,
      kind: "finding",
      headSha: parsed.headSha,
      samples: parsed.samples,
      findingCount: parsed.findingCount,
    };
  }

  if (review.state === "APPROVED") {
    const bodyCommitReferencesAgree = approvedReviewBodyCommitReferencesAgree(
      body,
      review.commit_id,
      allowShortCommitRefs,
    );
    if (
      cleanBodyContainsFindingSignals(body) ||
      !bodyCommitReferencesAgree ||
      !approvedReviewCleanBodyHasClosedGrammar(body)
    ) {
      return {
        ...base,
        kind: "malformed",
        reason: bodyCommitReferencesAgree
          ? "Codex review state conflicts with its non-clean body"
          : "Codex approved review body commit reference conflicts with native review commit",
      };
    }
    return {
      ...base,
      kind: "clean",
      headSha: review.commit_id.toLowerCase(),
    };
  }

  if (!body.startsWith("### 💡 Codex Review")) {
    return {
      ...base,
      kind: "malformed",
      reason: "unrecognized Codex terminal pull-request-review format",
    };
  }

  return {
    ...base,
    kind: "malformed",
    reason: "unrecognized Codex terminal pull-request-review format",
  };
}

export function codexInlineParentReviewBodyHasClosedGrammar(
  review,
  {
    allowShortCommitRefs = false,
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
  } = {},
) {
  return matchClosedInlineParentReviewTemplate(
    review,
    CODE_REVIEW_INLINE_PARENT_TEMPLATE,
    {
      allowShortCommitRefs,
      allowKnownReceiptEnvelope,
      allowBoundaryComments,
    },
  ).matched;
}

export function parseCodexSecurityIssueCommentArtifact(
  comment,
  {
    botLogins = DEFAULT_CODEX_BOT_LOGINS,
    allowShortCommitRefs = false,
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
  } = {},
) {
  if (
    !isCodexBot(comment?.user?.login, botLogins) ||
    !isCodexSecurityReviewBody(comment?.body, {
      allowKnownReceiptEnvelope,
      allowBoundaryComments,
    })
  ) {
    return null;
  }

  const base = providerArtifactIdentity(comment, "issue-comment");
  if (base.kind === "malformed") {
    return { ...base, lane: "security" };
  }
  if (!isTrustedCodexRestUser(comment.user, botLogins)) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      reason: "configured Codex Security Review issue-comment author is not a Bot",
    };
  }
  if (
    DEFAULT_CODEX_BOT_LOGINS.has(comment.user.login) &&
    comment.performed_via_github_app?.slug !== OFFICIAL_CODEX_APP_SLUG
  ) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      reason: `official Codex Security Review issue comment is not bound to ${OFFICIAL_CODEX_APP_SLUG}`,
    };
  }
  if (base.edited === true) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      reason: `Edited Codex Security Review issue comment ${base.id} has unobservable prior body history`,
    };
  }

  const matched = matchSecurityReviewCleanCommentTemplate(comment?.body, {
    allowShortCommitRefs,
    allowKnownReceiptEnvelope,
    allowBoundaryComments,
    containsFindingSignals: cleanBodyContainsFindingSignals,
  });
  if (matched.matched) {
    return {
      ...base,
      lane: "security",
      kind: "clean",
      commitRef: matched.commitRef,
    };
  }

  return {
    ...base,
    lane: "security",
    kind: "malformed",
    reason: matched.reasonCode === "missing_envelope"
      ? "Codex Security Review issue comment is missing the expected receipt envelope"
      : "Codex Security Review issue comment has unrecognized or non-clean format",
  };
}

export function parseCodexSecurityReviewArtifact(
  review,
  {
    botLogins = DEFAULT_CODEX_BOT_LOGINS,
    allowShortCommitRefs = false,
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
  } = {},
) {
  if (
    !isCodexBot(review?.user?.login, botLogins) ||
    !isCodexSecurityReviewBody(review?.body, {
      allowKnownReceiptEnvelope,
      allowBoundaryComments,
    })
  ) {
    return null;
  }

  const base = providerArtifactIdentity(
    {
      ...review,
      created_at: review.submitted_at || review.created_at,
      html_url: review.html_url,
    },
    "pull-request-review",
  );
  if (base.kind === "malformed") {
    return { ...base, lane: "security" };
  }
  if (!isTrustedCodexRestUser(review.user, botLogins)) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      reason: "configured Codex Security Review author is not a Bot",
    };
  }
  if (!isFullCommitSha(review.commit_id)) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      reason: "Codex Security Review is not bound to a full commit SHA",
    };
  }

  const parentCommit = review.commit_id.toLowerCase();
  if (review.state !== "COMMENTED") {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      headSha: parentCommit,
      reason: "Codex Security Review pull-request review has an unsupported review state",
    };
  }

  const matched = matchClosedInlineParentReviewTemplate(
    review,
    SECURITY_REVIEW_INLINE_PARENT_TEMPLATE,
    {
      allowShortCommitRefs,
      allowKnownReceiptEnvelope,
      allowBoundaryComments,
    },
  );
  if (matched.matched) {
    return {
      ...base,
      lane: "security",
      kind: "inline-parent",
      headSha: parentCommit,
      nativeCommitId: parentCommit,
    };
  }

  return {
    ...base,
    lane: "security",
    kind: "malformed",
    headSha: parentCommit,
    reason: matched.reasonCode === "commit_mismatch"
      ? "Codex Security Review body commit reference conflicts with native review commit"
      : "unrecognized Codex Security Review pull-request-review format",
  };
}

function normalizeRestDatabaseId(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : null;
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function providerArtifactIdentity(value, source) {
  const id = normalizeRestDatabaseId(value?.id);
  const carrierCreatedAt = value?.created_at || "";
  const carrierUpdatedAt = source === "issue-comment"
    ? value?.updated_at || ""
    : carrierCreatedAt;
  const revisionAt = carrierUpdatedAt || carrierCreatedAt;
  if (!id) {
    return {
      source,
      id: "invalid",
      createdAt: revisionAt,
      carrierCreatedAt,
      carrierUpdatedAt,
      revisionAt,
      url: value?.html_url || null,
      kind: "malformed",
      reason: `Codex ${source} does not have a valid positive integer id`,
    };
  }
  const identity = {
    source,
    id,
    createdAt: revisionAt,
    carrierCreatedAt,
    carrierUpdatedAt,
    revisionAt,
    edited: source === "issue-comment" && carrierUpdatedAt !== carrierCreatedAt,
    url: value?.html_url || null,
  };
  let createdAtMs;
  let updatedAtMs;
  try {
    if (!isValidTimestampString(carrierCreatedAt)) {
      throw new Error(`invalid Codex ${source} creation time: ${carrierCreatedAt}`);
    }
    if (!isValidTimestampString(carrierUpdatedAt)) {
      throw new Error(`invalid Codex ${source} revision time: ${carrierUpdatedAt}`);
    }
    createdAtMs = parseTimestamp(
      carrierCreatedAt,
      `Codex ${source} creation time`,
    );
    updatedAtMs = parseTimestamp(
      carrierUpdatedAt,
      `Codex ${source} revision time`,
    );
  } catch (error) {
    return {
      ...identity,
      orderingError: error.message,
    };
  }
  if (updatedAtMs < createdAtMs) {
    return {
      ...identity,
      orderingError: `Codex ${source} revision time precedes its creation time`,
    };
  }
  return identity;
}

function parseExactRepositoryBlobFindings(body, owner, repo) {
  if (!owner || !repo) {
    return { error: "repository identity is required for Codex finding links" };
  }

  const genericBlobUrls =
    body.match(/https:\/\/[^/\s)]+\/[^/\s)]+\/[^/\s)]+\/blob\/[^\s)]+/g) || [];
  const exactPattern =
    /https:\/\/github\.com\/([^/\s)]+)\/([^/\s)]+)\/blob\/([0-9a-f]{40})\/([^\s)#]+)#L(\d+)(?:-L\d+)?(?=$|[\s)])/gi;
  const matches = [...body.matchAll(exactPattern)];
  if (genericBlobUrls.length === 0 || matches.length !== genericBlobUrls.length) {
    return { error: "Codex finding must contain only exact full-SHA github.com blob links" };
  }

  const headShas = new Set();
  const samples = [];
  for (const match of matches) {
    if (match[1] !== owner || match[2] !== repo) {
      return { error: "Codex finding link targets a different repository" };
    }
    headShas.add(match[3].toLowerCase());
    samples.push(`${safeDecodeURIComponent(match[4])}:${match[5]}`);
  }
  if (headShas.size !== 1) {
    return { error: "Codex finding links target conflicting commits" };
  }

  return {
    headSha: [...headShas][0],
    samples: samples.slice(0, 3),
    findingCount: samples.length,
  };
}

function cleanBodyContainsFindingSignals(body) {
  return (
    /###\s*💡\s*Codex Review/i.test(body) ||
    /https:\/\/github\.com\/[^/\s)]+\/[^/\s)]+\/blob\/[^\s)]+/i.test(body) ||
    /!\[(?:P[0-3]|S[0-3])(?:\s+Badge)?\]\(https:\/\/img\.shields\.io\/badge\/[^)]+\)/i.test(body) ||
    /(?:^|\n)\s*(?:[-*]\s*)?\[(?:P[0-3]|S[0-3])\]\s+/i.test(body)
  );
}

function cleanIssueCommentParseDiagnostics(stage, reasonCode, extra = {}) {
  return {
    profile: CODEX_CLEAN_ISSUE_COMMENT_PARSE_PROFILE,
    stage,
    reasonCode,
    ...extra,
  };
}

function codexProviderServiceFailureBodyHasClosedGrammar(body) {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0] !== CODEX_PROVIDER_SERVICE_FAILURE_LEAD) return false;

  const fenceStart = skipBlankLines(lines, 1);
  if (
    lines[fenceStart] !== "```" ||
    lines[fenceStart + 1] !== "Unknown error" ||
    lines[fenceStart + 2] !== "```"
  ) {
    return false;
  }

  const disclosureStart = skipBlankLines(lines, fenceStart + 3);
  return disclosureStart < lines.length &&
    officialIssueCommentCleanDisclosureHasClosedGrammar(
      lines.slice(disclosureStart).join("\n"),
    );
}

function parseTopLevelCleanIssueCommentBody(
  body,
  allowShortCommitRefs,
  { classifyV2HashlessCleanRecovery = false } = {},
) {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const conclusion = lines[0] || "";
  if (!cleanIssueCommentConclusionHasClosedGrammar(conclusion)) {
    return {
      ok: false,
      stage: "conclusion",
      reasonCode: "conclusion_invalid",
      reason: "clean Codex issue comment does not match the closed clean-result grammar",
    };
  }

  let markerLineIndex = skipBlankLines(lines, 1);
  const markerLabels = body.match(/\*\*Reviewed commit:\*\*/gi) || [];
  const commitPattern = allowShortCommitRefs
    ? /^\*\*Reviewed commit:\*\*[ \t]*`([0-9a-f]{7,40})`[ \t]*$/
    : /^\*\*Reviewed commit:\*\*[ \t]*`([0-9a-f]{10}|[0-9a-f]{40})`[ \t]*$/;
  const markerMatch = commitPattern.exec(lines[markerLineIndex] || "");
  if (markerLabels.length !== 1 || !markerMatch) {
    return {
      ok: false,
      stage: "reviewed-commit",
      reasonCode: "reviewed_commit_marker_invalid",
      reason: "clean Codex issue comment must contain exactly one Reviewed commit marker",
      ...(classifyV2HashlessCleanRecovery &&
        markerLabels.length === 0 &&
        hashlessCleanIssueCommentHasClosedGrammar(body)
        ? { recoveryProvenance: CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE }
        : {}),
    };
  }
  if (markerLineIndex === 1) {
    return {
      ok: false,
      stage: "section-separator",
      reasonCode: "separator_invalid",
      reason: "clean Codex issue comment does not match the closed clean-result grammar",
    };
  }

  const commitRef = markerMatch[1].toLowerCase();
  let disclosureLineIndex = skipBlankLines(lines, markerLineIndex + 1);
  if (disclosureLineIndex === lines.length) {
    return { ok: true, commitRef, disclosurePresent: false };
  }
  if (disclosureLineIndex === markerLineIndex + 1) {
    return {
      ok: false,
      stage: "section-separator",
      reasonCode: "separator_invalid",
      reason: "clean Codex issue comment does not match the closed clean-result grammar",
      commitRefLength: commitRef.length,
    };
  }

  if (!officialIssueCommentCleanDisclosureHasClosedGrammar(lines.slice(disclosureLineIndex).join("\n"))) {
    return {
      ok: false,
      stage: "disclosure",
      reasonCode: "disclosure_invalid",
      reason: "clean Codex issue comment does not match the closed clean-result grammar",
      commitRefLength: commitRef.length,
    };
  }

  return { ok: true, commitRef, disclosurePresent: true };
}

function hashlessCleanIssueCommentHasClosedGrammar(body) {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length === 1) return true;
  if (lines[1]?.trim() !== "") return false;

  const disclosureStart = skipBlankLines(lines, 1);
  return disclosureStart === lines.length ||
    officialIssueCommentCleanDisclosureHasClosedGrammar(
      lines.slice(disclosureStart).join("\n"),
    );
}

function cleanIssueCommentConclusionHasClosedGrammar(line) {
  if (line === CODEX_CLEAN_COMMENT_LEAD) {
    return true;
  }
  const taglinePrefix = `${CODEX_CLEAN_COMMENT_LEAD} `;
  return (
    line.startsWith(taglinePrefix) &&
    cleanTaglineHasPresentationGrammar(line.slice(taglinePrefix.length))
  );
}

function cleanTaglineHasPresentationGrammar(value) {
  if (
    !value ||
    value.length > MAX_CODEX_CLEAN_TAGLINE_CODE_UNITS ||
    value !== value.trim()
  ) {
    return false;
  }

  if (CODEX_CLEAN_TAGLINE_SHORTCODES.has(value)) {
    return true;
  }

  const punctuation = value.at(-1);
  if (
    (punctuation === "." || punctuation === "!" || punctuation === "?") &&
    CODEX_CLEAN_TAGLINE_STEMS.has(value.slice(0, -1))
  ) {
    return true;
  }

  let emojiCount = 0;
  let previousWasSpace = false;
  for (const { segment } of EMOJI_GRAPHEME_SEGMENTER.segment(value)) {
    if (segment === " ") {
      if (emojiCount === 0 || previousWasSpace) {
        return false;
      }
      previousWasSpace = true;
      continue;
    }
    if (!EMOJI_RGI_GRAPHEME.test(segment)) {
      return false;
    }
    emojiCount += 1;
    if (emojiCount > MAX_CODEX_CLEAN_EMOJI_TAGLINE_GRAPHEMES) {
      return false;
    }
    previousWasSpace = false;
  }
  return emojiCount > 0 && !previousWasSpace;
}

function approvedReviewBodyCommitReferencesAgree(
  body,
  nativeCommitId,
  allowShortCommitRefs = false,
) {
  const commitId = String(nativeCommitId || "").toLowerCase();
  if (!isFullCommitSha(commitId)) {
    return false;
  }

  const references = allowShortCommitRefs
    ? [...String(body || "").matchAll(/`([0-9a-f]{7,40})`/gi)]
    : [...String(body || "").matchAll(/`([0-9a-f]{40}|[0-9a-f]{10})`/gi)];
  return references.every((reference) => {
    const normalized = reference[1].toLowerCase();
    return normalized.length === 40
      ? normalized === commitId
      : commitId.startsWith(normalized);
  });
}

function approvedReviewCleanBodyHasClosedGrammar(body) {
  if (!body || body === "Looks good.") {
    return true;
  }
  if (body.length > 2_000 || /https?:\/\/|```|<!--|-->|<\/?[a-z][^>]*>/i.test(body)) {
    return false;
  }

  const lines = body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (
    lines.length === 0 ||
    lines.length > 2 ||
    lines.at(-1) !== "No findings." ||
    lines.filter((line) => line === "No findings.").length !== 1
  ) {
    return false;
  }

  const target = "`[A-Za-z0-9_./:@+-]+`";
  const targetList = `${target}(?:, ${target})*(?:,? and ${target})?`;
  const structuredSummary = new RegExp(
    `^(?:Review coverage|Coverage): (${targetList})\\.?$`,
  );
  return lines.slice(0, -1).every((line) => {
    if (line.length > 240) {
      return false;
    }
    const match = structuredSummary.exec(line);
    if (!match) {
      return false;
    }
    const targets = [...match[1].matchAll(/`([^`]+)`/g)].map(
      (targetMatch) => targetMatch[1],
    );
    return targets.every((coverageTarget) => !coverageTargetContainsFindingLexeme(coverageTarget));
  });
}

function coverageTargetContainsFindingLexeme(target) {
  const normalized = target.trim().toLowerCase();
  return /^(?:p[0-3]|s[0-3]|critical|high|medium|low|findings?|blocker|blocking|found|detected|data-loss|auth-bypass)$/.test(
    normalized,
  );
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidTimestampString(value) {
  if (!isNonEmptyString(value)) {
    return false;
  }
  const match = STRICT_UTC_TIMESTAMP.exec(value);
  if (!match) {
    return false;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return false;
  }
  const canonical = `${match[1]}.${(match[2] || "").padEnd(3, "0")}Z`;
  return new Date(parsed).toISOString() === canonical;
}

export function parseTimestamp(value, description) {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`invalid ${description}: ${value}`);
  }
  return parsed;
}
