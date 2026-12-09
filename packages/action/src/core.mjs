import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

export const STATUS_CONTEXT = process.env.STATUS_CONTEXT || "codex/review-gate";
export const STATE_MARKER = process.env.STATE_MARKER || "codex-review-gate-state";
export const MARKER_COMMENT = process.env.MARKER_COMMENT || "codex-review-gate-marker";
export const STATE_VERSION = 1;
export const MARKER_STATE_CONFLICT_DESCRIPTION =
  "Multiple controlled Codex markers need manual recovery";
export const MAX_STATE_COMMENT_BYTES = 60 * 1024;
export const MAX_FINDING_ID_SAMPLES = 4;
export const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
export const OFFICIAL_CODEX_APP_SLUG = "chatgpt-codex-connector";
export const V2_OFFICIAL_CODEX_BOT_LOGIN =
  "chatgpt-codex-connector[bot]";
export const CODEX_CLEAN_COMMENT_LEAD = "Codex Review: Didn't find any major issues.";
export const CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE =
  "codex-v2-hashless-clean-closed-grammar-v1";
const CODEX_REVIEW_RECEIPT_ENVELOPE_V1 = "<!-- codex-review-receipt:v1 -->";
const CODEX_PROVIDER_SERVICE_FAILURE_LEAD =
  "Codex Review: Something went wrong. Try again later by commenting “@codex review”.";
const MAX_CODEX_TERMINAL_HEADING_CODE_UNITS = 512;
const MAX_CODEX_TERMINAL_HEADING_GRAPHEMES = 64;
const MAX_CODEX_CLEAN_TAGLINE_CODE_UNITS = 160;
const MAX_CODEX_CLEAN_EMOJI_TAGLINE_GRAPHEMES = 8;
const CODEX_CLEAN_ISSUE_COMMENT_PARSE_PROFILE = "top-level-clean-issue-comment-v2";
const CODEX_CLEAN_ISSUE_COMMENT_DISCLOSURE_PROFILE = "official-codex-disclosure-v1";
const MAX_FINDING_ID_SAMPLE_CODE_UNITS = 96;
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
const AUDIT_BOOTSTRAP_STATES = new Set(["open", "closed"]);
const AUDIT_STATUS_STATES = new Set(["pending", "success", "failure"]);
const ACTIVE_MARKER_STATES = new Set(["waiting_ack", "waiting_result"]);
const CLOSED_MARKER_OUTCOMES = new Set([
  "failed_findings",
  "missed_ack",
  "obsolete_head",
  "passed",
  "stalled",
  "state_lost",
  "timed_out",
]);
const MARKER_COMMENT_STATES = new Set([
  ...ACTIVE_MARKER_STATES,
  ...CLOSED_MARKER_OUTCOMES,
]);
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

export const DEFAULT_TRUSTED_COMMENT_LOGINS = new Set(["github-actions[bot]"]);

export class GateFailure extends Error {
  constructor(state, description, message) {
    super(message);
    this.name = "GateFailure";
    this.state = state;
    this.description = description;
  }
}

export class NonJsonResponseError extends Error {
  constructor(description, text) {
    const preview = truncate(String(text || "").replace(/\s+/g, " ").trim(), 200) || "<empty>";
    super(`${description} returned a non-JSON response: ${preview}`);
    this.name = "NonJsonResponseError";
    this.preview = preview;
  }
}

export function parseLoginSet(raw, fallback) {
  if (!raw || !raw.trim()) {
    return new Set(fallback);
  }
  return new Set(
    raw
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

export function normalizeEventMode(raw) {
  const mode = raw || "standard";
  if (mode === "standard" || mode === "comment-only" || mode === "full") {
    return mode;
  }
  throw new Error("CODEX_REVIEW_GATE_EVENT_MODE must be exactly standard, comment-only, or full");
}

export function eventModeHandlesEvent(eventName, eventMode = "standard") {
  const mode = normalizeEventMode(eventMode);
  if (eventName === "pull_request_review") {
    return mode !== "comment-only";
  }
  if (eventName === "pull_request_review_comment") {
    return mode === "full";
  }
  return true;
}

export function eventMayHaveReadOnlyDependabotToken(eventName) {
  return new Set([
    "pull_request_target",
    "issue_comment",
    "pull_request_review",
    "pull_request_review_comment",
  ]).has(eventName || "");
}

export function pullRequestIsDependabot(pullRequest) {
  return pullRequest?.user?.login === "dependabot[bot]";
}

export function autoRetryEnabled(raw) {
  return String(raw || "").trim().toLowerCase() !== "false";
}

export function failedFindingsRecoveryEnabled(raw) {
  return String(raw || "").trim().toLowerCase() !== "false";
}

export function normalizeFailedFindingsRecoveryMode(raw) {
  const mode = String(raw || "").trim().toLowerCase() || "head";
  if (mode === "head" || mode === "fresh") {
    return mode;
  }
  throw new Error("FAILED_FINDINGS_RECOVERY_MODE must be exactly head or fresh");
}

export function shouldFailFindingsBeforeMarker({ findingsCount, freshHeadMarkerAllowed }) {
  if (Number(findingsCount || 0) <= 0) {
    return false;
  }

  return !freshHeadMarkerAllowed;
}

export function shouldCreateFreshHeadMarker({
  allowCreateMarker,
  hasActiveMarker,
  headChanged,
  stateNeedsFreshMarker,
}) {
  return Boolean(allowCreateMarker && !hasActiveMarker && (headChanged || stateNeedsFreshMarker));
}

export function shouldSkipScheduledScanWithoutMarker({
  triggerKind,
  allowCreateMarker,
  dependabotScheduleRecovery,
  hasActiveMarker,
  headChanged,
  stateNeedsFreshMarker,
}) {
  return Boolean(
    triggerKind === "scan" &&
      !allowCreateMarker &&
      !dependabotScheduleRecovery &&
      !hasActiveMarker &&
      !headChanged &&
      !stateNeedsFreshMarker,
  );
}

export function hasTrustedGateStateOrMarker(comments, trustedLogins = DEFAULT_TRUSTED_COMMENT_LOGINS) {
  return Boolean(
    findLatestTrustedStateComment(comments, trustedLogins) ||
      findLatestTrustedMarkerComment(comments, trustedLogins),
  );
}

export function isRetryableHttpStatus(status) {
  return RETRYABLE_HTTP_STATUSES.has(Number(status));
}

export function restRequestRetryAllowed(method, path, status) {
  if (!isRetryableHttpStatus(status)) {
    return false;
  }

  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod === "GET" || normalizedMethod === "PATCH") {
    return true;
  }

  return normalizedMethod === "POST" && path.includes("/statuses/");
}

export function retryAfterDelayMs(retryAfter, fallbackMs) {
  if (typeof retryAfter !== "string" || retryAfter.length === 0) {
    return fallbackMs;
  }

  if (/^[0-9]+$/.test(retryAfter)) {
    const retryAfterSeconds = Number(retryAfter);
    return Number.isSafeInteger(retryAfterSeconds)
      ? retryAfterSeconds * 1000
      : Number.MAX_SAFE_INTEGER;
  }

  const retryAt = /^[A-Za-z]{3}, .+ GMT$/.test(retryAfter)
    ? Date.parse(retryAfter)
    : Number.NaN;
  if (!Number.isNaN(retryAt)) {
    return Math.max(0, retryAt - Date.now());
  }

  return fallbackMs;
}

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

function normalizeCodexCommentBody(body, { trim = true } = {}) {
  const source = String(body || "");
  return (trim ? source.trim() : source)
    .replace(/\r\n?|[\u000B\u000C\u0085\u2028\u2029]/g, "\n");
}

function htmlCommentEnd(body, start) {
  const close = body.indexOf("-->", start + 4);
  return close < 0 ? -1 : close + 3;
}

function boundaryCommentIsVisibleCode(body, start) {
  if (boundaryCommentHasLocalCodePrefix(body, start)) return true;

  const lineStart = body.lastIndexOf("\n", start - 1) + 1;
  let fence = null;
  for (const line of body.slice(0, lineStart).split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (!marker) continue;
    if (fence === null) {
      fence = { char: marker[0], length: marker.length };
    } else if (
      marker[0] === fence.char &&
      marker.length >= fence.length &&
      /^ {0,3}(`{3,}|~{3,})[\t ]*$/u.test(line)
    ) {
      fence = null;
    }
  }
  if (fence !== null) return true;

  let inlineCodeRun = 0;
  for (let cursor = lineStart; cursor < start;) {
    if (body[cursor] !== "`" || (cursor > lineStart && body[cursor - 1] === "\\")) {
      cursor += 1;
      continue;
    }
    let runEnd = cursor + 1;
    while (body[runEnd] === "`") runEnd += 1;
    const length = runEnd - cursor;
    if (inlineCodeRun === 0) {
      inlineCodeRun = length;
    } else if (inlineCodeRun === length) {
      inlineCodeRun = 0;
    }
    cursor = runEnd;
  }
  return inlineCodeRun !== 0;
}

function boundaryCommentHasLocalCodePrefix(body, start) {
  let precedingBackslashes = 0;
  for (let cursor = start - 1; cursor >= 0 && body[cursor] === "\\"; cursor -= 1) {
    precedingBackslashes += 1;
  }
  if (precedingBackslashes % 2 === 1) return true;

  const lineStart = body.lastIndexOf("\n", start - 1) + 1;
  const prefix = body.slice(lineStart, start);
  if (/^ {0,3}>/u.test(prefix) || /^[ \t]+$/u.test(prefix)) {
    let indentationColumns = 0;
    for (const character of prefix) {
      indentationColumns += character === "\t" ? 4 - (indentationColumns % 4) : 1;
    }
    if (indentationColumns >= 4 || /^ {0,3}>/u.test(prefix)) return true;
  }
  return false;
}

function stripBoundaryHtmlComments(body) {
  let projected = body;
  let cursor = 0;
  while (cursor < projected.length) {
    const commentStart = projected.indexOf("<!--", cursor);
    if (commentStart < 0) break;
    if (projected.slice(cursor, commentStart).trim() !== "") break;
    const commentEnd = htmlCommentEnd(projected, commentStart);
    if (commentEnd < 0) break;
    const lineStart = projected.lastIndexOf("\n", commentStart - 1) + 1;
    const indentation = projected.slice(lineStart, commentStart);
    if (
      /^ {0,3}>/u.test(indentation) ||
      /^[ \t]+$/u.test(indentation) && indentationColumns(indentation) >= 4
    ) break;
    cursor = commentEnd;
  }
  if (cursor > 0) projected = projected.slice(cursor);

  let suffixStart = projected.length;
  let scanEnd = projected.trimEnd().length;
  suffixStart = scanEnd;
  while (scanEnd > 0) {
    const commentStart = projected.lastIndexOf("<!--", scanEnd - 1);
    if (commentStart < 0 || htmlCommentEnd(projected, commentStart) !== scanEnd) break;
    if (boundaryCommentHasLocalCodePrefix(projected, commentStart)) break;
    suffixStart = commentStart;
    scanEnd = projected.slice(0, suffixStart).trimEnd().length;
  }
  if (
    suffixStart < projected.trimEnd().length &&
    !boundaryCommentIsVisibleCode(projected, suffixStart)
  ) {
    projected = projected.slice(0, suffixStart);
  }
  return projected.trim();
}

function indentationColumns(indentation) {
  let columns = 0;
  for (const character of indentation) {
    columns += character === "\t" ? 4 - (columns % 4) : 1;
  }
  return columns;
}

export function projectCodexBodyForGrammar(
  body,
  { allowBoundaryComments = false } = {},
) {
  const normalized = normalizeCodexCommentBody(body, {
    trim: allowBoundaryComments !== true,
  });
  return allowBoundaryComments === true
    ? stripBoundaryHtmlComments(normalized)
    : normalized;
}

function unwrapKnownCodexReviewReceiptEnvelope(body) {
  const markerLine = `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n`;
  if (
    !body.startsWith(markerLine) ||
    body.split(CODEX_REVIEW_RECEIPT_ENVELOPE_V1).length !== 2
  ) {
    return body;
  }

  const lines = body.slice(markerLine.length).split("\n");
  let blankSeparatorLines = 0;
  while (
    blankSeparatorLines < lines.length &&
    /^[ \t]*$/u.test(lines[blankSeparatorLines])
  ) {
    blankSeparatorLines += 1;
  }
  if (blankSeparatorLines === 0) {
    return body;
  }

  return lines.slice(blankSeparatorLines).join("\n");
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
  const normalizedBody = normalizeCodexCommentBody(comment?.body, {
    trim: allowBoundaryComments !== true,
  });
  const receiptBody = allowKnownReceiptEnvelope === true
    ? unwrapKnownCodexReviewReceiptEnvelope(normalizedBody)
    : normalizedBody;
  const body = allowBoundaryComments === true
    ? stripBoundaryHtmlComments(receiptBody)
    : receiptBody;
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
  const normalizedBody = allowBoundaryComments === true
    ? normalizeCodexCommentBody(review?.body, { trim: false })
    : allowKnownReceiptEnvelope === true
      ? normalizeCodexCommentBody(review?.body)
      : String(review?.body || "").trim();
  const receiptBody = allowKnownReceiptEnvelope === true
    ? unwrapKnownCodexReviewReceiptEnvelope(normalizedBody)
    : normalizedBody;
  const body = allowBoundaryComments === true
    ? stripBoundaryHtmlComments(receiptBody)
    : receiptBody;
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
  if (review?.state !== "COMMENTED" || !isFullCommitSha(review?.commit_id)) {
    return false;
  }

  const normalizedBody = normalizeCodexCommentBody(review.body, {
    trim: allowBoundaryComments !== true,
  });
  const receiptBody = allowKnownReceiptEnvelope === true
    ? unwrapKnownCodexReviewReceiptEnvelope(normalizedBody)
    : normalizedBody;
  const receiptEnvelopeWasUnwrapped =
    allowKnownReceiptEnvelope === true && receiptBody !== normalizedBody;
  const body = allowBoundaryComments === true
    ? stripBoundaryHtmlComments(receiptBody)
    : receiptBody;
  if (!body || body.length > 5_000) {
    return false;
  }
  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (
    lines[0] !== "### 💡 Codex Review" ||
    lines[1] !== "Here are some automated review suggestions for this pull request."
  ) {
    return false;
  }

  const commitPattern = allowShortCommitRefs
    ? /^\*\*Reviewed commit:\*\* `([0-9a-f]{7,40})`$/i
    : /^\*\*Reviewed commit:\*\* `([0-9a-f]{10}|[0-9a-f]{40})`$/i;
  const parentCommit = review.commit_id.toLowerCase();
  const reviewedCommit = commitPattern.exec(lines[2] || "")?.[1]?.toLowerCase();
  let disclosureStart = 2;
  if (reviewedCommit) {
    if (
      reviewedCommit.length === 40
        ? reviewedCommit !== parentCommit
        : !parentCommit.startsWith(reviewedCommit)
    ) {
      return false;
    }
    disclosureStart = 3;
  } else if (
    (!receiptEnvelopeWasUnwrapped && allowBoundaryComments !== true) ||
    lines.some((line) => /^\*\*Reviewed commit:\*\*/i.test(line))
  ) {
    return false;
  }

  return officialIssueCommentCleanDisclosureHasClosedGrammar(
    lines.slice(disclosureStart).join("\n"),
  );
}

const CODEX_SECURITY_REVIEW_HEADINGS = new Set([
  "### 🛡️ Codex Security Review · _Automatically triggered_",
  "### 🛡️ Codex Security Review",
]);
const CODEX_SECURITY_REVIEW_CLEAN_LEAD =
  "Security review completed. No security issues were found in this pull request.";
const CODEX_SECURITY_REVIEW_INLINE_PARENT_LEAD =
  "Here are some automated security review suggestions for this pull request.";
const CODEX_SECURITY_REVIEW_REPORT_LINK_PATTERN =
  /^\[View security finding report\]\(https:\/\/chatgpt\.com\/codex\/cloud\/tasks\/task_[a-zA-Z0-9_]+\)$/u;
const CODEX_SECURITY_REVIEW_REPORT_NOTICE =
  "_Only the user who started this review can view the report in Codex._";

function projectCodexTemplateBody(
  rawBody,
  {
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
  } = {},
) {
  const normalizedBody = normalizeCodexCommentBody(rawBody, {
    trim: allowBoundaryComments !== true,
  });
  const receiptBody = allowKnownReceiptEnvelope === true
    ? unwrapKnownCodexReviewReceiptEnvelope(normalizedBody)
    : normalizedBody;
  const receiptEnvelopeWasUnwrapped =
    allowKnownReceiptEnvelope === true && receiptBody !== normalizedBody;
  const body = allowBoundaryComments === true
    ? stripBoundaryHtmlComments(receiptBody)
    : receiptBody;
  return { body, receiptEnvelopeWasUnwrapped };
}

export function isCodexSecurityReviewBody(
  rawBody,
  {
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
  } = {},
) {
  const { body } = projectCodexTemplateBody(rawBody, {
    allowKnownReceiptEnvelope,
    allowBoundaryComments,
  });
  if (!body) {
    return false;
  }
  const firstLine = body
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean) || "";
  return /^#{1,6}[ \t]+(?:🛡\uFE0F?[ \t]+)?Codex Security Review\b/iu.test(firstLine);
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

  const { body, receiptEnvelopeWasUnwrapped } = projectCodexTemplateBody(comment?.body, {
    allowKnownReceiptEnvelope,
    allowBoundaryComments,
  });
  if (!receiptEnvelopeWasUnwrapped) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      reason: "Codex Security Review issue comment is missing the expected receipt envelope",
    };
  }
  if (!body || body.length > 5_000 || cleanBodyContainsFindingSignals(body)) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      reason: "Codex Security Review issue comment has unrecognized or non-clean format",
    };
  }

  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const commitPattern = allowShortCommitRefs
    ? /^\*\*Reviewed commit:\*\* `([0-9a-f]{7,40})`$/i
    : /^\*\*Reviewed commit:\*\* `([0-9a-f]{10}|[0-9a-f]{40})`$/i;
  const commitRef = commitPattern.exec(lines[2] || "")?.[1]?.toLowerCase() || null;

  if (
    CODEX_SECURITY_REVIEW_HEADINGS.has(lines[0]) &&
    lines[1] === CODEX_SECURITY_REVIEW_CLEAN_LEAD &&
    commitRef !== null &&
    CODEX_SECURITY_REVIEW_REPORT_LINK_PATTERN.test(lines[3] || "") &&
    lines[4] === CODEX_SECURITY_REVIEW_REPORT_NOTICE &&
    officialSecurityReviewDisclosureHasClosedGrammar(lines.slice(5).join("\n"))
  ) {
    return {
      ...base,
      lane: "security",
      kind: "clean",
      commitRef,
    };
  }

  return {
    ...base,
    lane: "security",
    kind: "malformed",
    reason: "Codex Security Review issue comment has unrecognized or non-clean format",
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

  const { body, receiptEnvelopeWasUnwrapped } = projectCodexTemplateBody(review?.body, {
    allowKnownReceiptEnvelope,
    allowBoundaryComments,
  });
  if (!body || body.length > 5_000) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      headSha: parentCommit,
      reason: "unrecognized Codex Security Review pull-request-review format",
    };
  }

  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (
    !CODEX_SECURITY_REVIEW_HEADINGS.has(lines[0]) ||
    lines[1] !== CODEX_SECURITY_REVIEW_INLINE_PARENT_LEAD
  ) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      headSha: parentCommit,
      reason: "unrecognized Codex Security Review pull-request-review format",
    };
  }

  const commitPattern = allowShortCommitRefs
    ? /^\*\*Reviewed commit:\*\* `([0-9a-f]{7,40})`$/i
    : /^\*\*Reviewed commit:\*\* `([0-9a-f]{10}|[0-9a-f]{40})`$/i;
  const reviewedCommit = commitPattern.exec(lines[2] || "")?.[1]?.toLowerCase() || null;
  let disclosureStart = 2;
  if (reviewedCommit) {
    if (
      reviewedCommit.length === 40
        ? reviewedCommit !== parentCommit
        : !parentCommit.startsWith(reviewedCommit)
    ) {
      return {
        ...base,
        lane: "security",
        kind: "malformed",
        headSha: parentCommit,
        reason: "Codex Security Review body commit reference conflicts with native review commit",
      };
    }
    disclosureStart = 3;
  } else if (
    (!receiptEnvelopeWasUnwrapped && allowBoundaryComments !== true) ||
    lines.some((line) => /^\*\*Reviewed commit:\*\*/i.test(line))
  ) {
    return {
      ...base,
      lane: "security",
      kind: "malformed",
      headSha: parentCommit,
      reason: "unrecognized Codex Security Review pull-request-review format",
    };
  }

  if (officialSecurityReviewDisclosureHasClosedGrammar(lines.slice(disclosureStart).join("\n"))) {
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
    reason: "unrecognized Codex Security Review pull-request-review format",
  };
}

export function sortCodexArtifactsNewestFirst(artifacts) {
  return [...(artifacts || [])].sort((left, right) => {
    const byCreatedAt =
      parseTimestamp(right.createdAt, "Codex artifact creation time") -
      parseTimestamp(left.createdAt, "Codex artifact creation time");
    if (byCreatedAt !== 0) {
      return byCreatedAt;
    }
    if (left.source !== right.source) {
      return 0;
    }
    return compareProviderArtifactIds(right.id, left.id);
  });
}

export function collectCodexThreadEvidence(
  reviewComments,
  reviews,
  reviewThreads,
  botLogins = DEFAULT_CODEX_BOT_LOGINS,
  headSha = "",
) {
  const reviewCommentsList = reviewComments || [];
  const errors = [];
  const transientErrors = [];
  const normalizedHeadSha = isFullCommitSha(headSha)
    ? String(headSha).toLowerCase()
    : "";
  if (!normalizedHeadSha) {
    errors.push("current head is not a full commit SHA");
  }
  const reviewById = new Map();
  const restCommentByNodeId = new Map();
  const restCommentByDatabaseId = new Map();
  const threadByNodeId = new Map();
  const graphqlCommentByDatabaseId = new Map();
  const reviewThreadIds = new Set();
  const verifiedRestCommentNodeIds = new Set();
  const validatedCodexInlineParentReviewIds = new Set();
  const findingByThreadId = new Map();
  const conflictingThreadBindings = new Set();

  for (const review of reviews || []) {
    const reviewId = normalizeRestDatabaseId(review?.id);
    if (!reviewId) {
      errors.push("REST review snapshot contains a review without a valid numeric id");
    } else if (reviewById.has(reviewId)) {
      errors.push(`REST review snapshot contains duplicate numeric id ${reviewId}`);
    } else {
      reviewById.set(reviewId, review);
    }
  }

  for (const comment of reviewCommentsList) {
    const databaseId = normalizeRestDatabaseId(comment?.id);
    const nodeId = normalizeOpaqueNodeId(comment?.node_id);
    if (!databaseId) {
      errors.push("REST review-comment snapshot contains a comment without a valid numeric id");
    } else if (restCommentByDatabaseId.has(databaseId)) {
      errors.push(`REST review-comment snapshot contains duplicate numeric id ${databaseId}`);
    } else {
      restCommentByDatabaseId.set(databaseId, comment);
    }
    if (!nodeId) {
      errors.push(
        `REST review-comment ${databaseId || "<unknown>"} is missing a valid opaque node_id`,
      );
    } else if (restCommentByNodeId.has(nodeId)) {
      errors.push(`REST review-comment snapshot contains duplicate node_id ${nodeId}`);
    } else {
      restCommentByNodeId.set(nodeId, comment);
    }
  }

  for (const thread of reviewThreads || []) {
    const threadId = normalizeOpaqueNodeId(thread?.id);
    if (!threadId) {
      errors.push(
        "GraphQL review-thread snapshot contains a thread without a valid opaque id",
      );
      continue;
    }
    if (reviewThreadIds.has(threadId)) {
      errors.push(
        `GraphQL review-thread snapshot contains duplicate or conflicting thread id ${threadId}`,
      );
      continue;
    }
    reviewThreadIds.add(threadId);

    if (typeof thread?.isResolved !== "boolean") {
      errors.push(
        `GraphQL review thread ${threadId} has a non-boolean isResolved value`,
      );
      continue;
    }
    const comments = thread?.comments?.nodes || [];
    const unresolved = !thread.isResolved;
    const threadLabel = unresolved
      ? "unresolved review thread"
      : "resolved review thread";
    if (unresolved && comments.length === 0) {
      transientErrors.push(
        `unresolved review thread ${threadId} has no loaded GraphQL comments`,
      );
    }
    for (const graphqlComment of comments) {
      const nodeId = normalizeOpaqueNodeId(graphqlComment?.id);
      const databaseId = normalizeGraphqlDatabaseId(
        graphqlComment?.fullDatabaseId,
      );
      if (!nodeId) {
        errors.push(
          `${threadLabel} ${threadId} contains a GraphQL comment without a valid opaque id`,
        );
        continue;
      }

      const priorNode = threadByNodeId.get(nodeId);
      if (priorNode) {
        const priorThreadId = String(priorNode.thread.id || "unknown");
        errors.push(priorThreadId === threadId
          ? `GraphQL review comment opaque id ${nodeId} appears more than once in thread ${threadId}`
          : `GraphQL review comment opaque id ${nodeId} appears in multiple review threads`);
        continue;
      }
      threadByNodeId.set(nodeId, { thread, unresolved });

      if (!databaseId) {
        errors.push(
          `${threadLabel} ${threadId} contains GraphQL comment ${nodeId} ` +
            "without a valid fullDatabaseId",
        );
        continue;
      }

      const priorDatabaseId = graphqlCommentByDatabaseId.get(databaseId);
      if (priorDatabaseId) {
        const priorThreadId = String(priorDatabaseId.thread.id || "unknown");
        errors.push(priorThreadId === threadId
          ? `GraphQL review comment fullDatabaseId ${databaseId} appears more than once in thread ${threadId}`
          : `GraphQL review comment fullDatabaseId ${databaseId} appears in multiple review threads`);
      } else {
        graphqlCommentByDatabaseId.set(databaseId, {
          thread,
          unresolved,
          nodeId,
        });
      }

      const restComment = restCommentByNodeId.get(nodeId);
      if (!restComment) {
        const conflictingRestComment = restCommentByDatabaseId.get(databaseId);
        if (conflictingRestComment) {
          errors.push(
            `${threadLabel} ${threadId} maps GraphQL fullDatabaseId ` +
              `${databaseId} to opaque id ${nodeId}, but REST maps it to conflicting ` +
              `node_id ${normalizeOpaqueNodeId(conflictingRestComment.node_id) || "<invalid>"}`,
          );
          continue;
        }
        transientErrors.push(
          `${threadLabel} ${threadId} contains GraphQL comment ${nodeId} ` +
            "missing from the complete REST review-comment snapshot",
        );
        continue;
      }
      const restDatabaseId = normalizeRestDatabaseId(restComment.id);
      if (restDatabaseId !== databaseId) {
        errors.push(
          `${threadLabel} ${threadId} maps GraphQL comment ${nodeId} ` +
            `fullDatabaseId ${databaseId} to conflicting REST numeric id ` +
            `${restDatabaseId || "<invalid>"}`,
        );
        continue;
      }
      verifiedRestCommentNodeIds.add(nodeId);
    }
  }

  for (const comment of reviewCommentsList) {
    if (!isCodexBot(comment?.user?.login, botLogins)) {
      continue;
    }

    const nodeId = normalizeOpaqueNodeId(comment.node_id);
    if (!nodeId) {
      continue;
    }
    const threadRecord = threadByNodeId.get(nodeId);
    if (!threadRecord) {
      transientErrors.push(`review comment ${comment.id} has no loaded review thread`);
      continue;
    }
    const { thread, unresolved } = threadRecord;
    if (!verifiedRestCommentNodeIds.has(nodeId)) {
      continue;
    }

    if (!isTrustedCodexRestUser(comment.user, botLogins)) {
      errors.push(`review comment ${comment.id} author is not a Bot`);
      continue;
    }

    const reviewId = comment.pull_request_review_id;
    const normalizedReviewId = normalizeRestDatabaseId(reviewId);
    if (!normalizedReviewId) {
      errors.push(`review comment ${comment.id} has no valid parent review id`);
      continue;
    }
    const parentReview = reviewById.get(normalizedReviewId);
    if (!parentReview) {
      transientErrors.push(`review comment ${comment.id} has no loaded parent review`);
      continue;
    }
    if (!isTrustedCodexRestUser(parentReview.user, botLogins)) {
      errors.push(`review comment ${comment.id} parent review author is not a configured Bot`);
      continue;
    }
    if (!isFullCommitSha(parentReview.commit_id) || !isFullCommitSha(comment.original_commit_id)) {
      errors.push(`review comment ${comment.id} is not bound through full commit SHAs`);
      continue;
    }
    if (parentReview.commit_id.toLowerCase() !== comment.original_commit_id.toLowerCase()) {
      errors.push(`review comment ${comment.id} original commit conflicts with its parent review`);
      continue;
    }

    validatedCodexInlineParentReviewIds.add(normalizedReviewId);

    if (unresolved) {
      const threadId = String(thread.id || `comment:${comment.id}`);
      const location = [
        thread.path || comment.path,
        thread.line || comment.line || comment.original_line,
      ].filter((part) => part !== null && part !== undefined).join(":");
      const sample = location || `review comment ${comment.id}`;
      const parentHeadSha = parentReview.commit_id.toLowerCase();
      const existing = findingByThreadId.get(threadId);
      if (!existing) {
        findingByThreadId.set(threadId, {
          id: `thread:${threadId}`,
          samples: new Set([sample]),
          headShas: new Set([parentHeadSha]),
        });
      } else {
        existing.samples.add(sample);
        existing.headShas.add(parentHeadSha);
      }
      if (
        existing &&
        existing.headShas.size > 1 &&
        !conflictingThreadBindings.has(threadId)
      ) {
        conflictingThreadBindings.add(threadId);
        errors.push(
          `unresolved review thread ${threadId} contains Codex findings bound to conflicting parent commits`,
        );
      }
    }
  }

  const findings = [...findingByThreadId.values()].map((finding) => {
    const headShas = [...finding.headShas].sort();
    const samples = [...finding.samples].sort();
    return {
      id: finding.id,
      sample: samples[0],
      headSha: headShas[0],
      currentHead: headShas.includes(normalizedHeadSha),
      ...(headShas.length > 1 ? { headShas } : {}),
    };
  });
  return {
    count: findings.length,
    ids: findings.map((finding) => finding.id),
    samples: findings.map((finding) => finding.sample).slice(0, 3),
    errors,
    transientErrors,
    validatedCodexInlineParentReviewIds: [...validatedCodexInlineParentReviewIds],
    findings,
  };
}

export function collectUnresolvedCodexThreadFindings(
  reviewComments,
  reviews,
  reviewThreads,
  botLogins = DEFAULT_CODEX_BOT_LOGINS,
  headSha = "",
) {
  const evidence = collectCodexThreadEvidence(
    reviewComments,
    reviews,
    reviewThreads,
    botLogins,
    headSha,
  );
  return {
    count: evidence.count,
    ids: evidence.ids,
    samples: evidence.samples,
    errors: evidence.errors,
    transientErrors: evidence.transientErrors,
  };
}

function normalizeOpaqueNodeId(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    /\s/.test(value)
  ) {
    return null;
  }
  return value;
}

function normalizeRestDatabaseId(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : null;
}

function normalizeGraphqlDatabaseId(value) {
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value)
    ? value
    : null;
}

export function isTrustedCommentAuthor(login, trustedLogins = DEFAULT_TRUSTED_COMMENT_LOGINS) {
  return trustedLogins.has(login || "");
}

export function reactionIdentity(reaction) {
  if (!reaction) {
    return null;
  }

  return {
    id: String(reaction.id),
    content: reaction.content,
    createdAt: reaction.created_at,
    user: reaction.user?.login || "",
  };
}

export function issueCommentIdentity(comment) {
  if (!comment) {
    return null;
  }

  return {
    id: String(comment.id),
    createdAt: comment.updated_at || comment.created_at,
    carrierCreatedAt: comment.created_at || "",
    carrierUpdatedAt: comment.updated_at || "",
    user: comment.user?.login || "",
    url: comment.html_url || null,
  };
}

export function summarizeCodexReactions(reactions, botLogins = DEFAULT_CODEX_BOT_LOGINS) {
  return {
    plusOne: selectLatestCodexAuditReaction(reactions, botLogins),
    eyes: selectLatestCodexReaction(reactions, "eyes", botLogins),
  };
}

export function summarizeCodexSignalReactions(
  issueReactions,
  markerCommentReactions,
  botLogins = DEFAULT_CODEX_BOT_LOGINS,
) {
  const reactions = summarizeCodexReactions(
    [...(issueReactions || []), ...(markerCommentReactions || [])],
    botLogins,
  );
  return {
    plusOne: null,
    eyes: reactions.eyes,
  };
}

export function selectLatestCodexReaction(reactions, content, botLogins = DEFAULT_CODEX_BOT_LOGINS) {
  const matches = reactions
    .filter((reaction) => reaction.content === content && isCodexBot(reaction.user?.login, botLogins))
    .map(reactionIdentity);

  matches.sort((left, right) => {
    const byCreatedAt = parseTimestamp(right.createdAt, "reaction creation time") -
      parseTimestamp(left.createdAt, "reaction creation time");
    if (byCreatedAt !== 0) {
      return byCreatedAt;
    }
    return Number(right.id) - Number(left.id);
  });

  return matches[0] || null;
}

function selectLatestCodexAuditReaction(reactions, botLogins) {
  const matches = reactions
    .filter((reaction) =>
      reaction?.content === "+1" && isCodexBot(reaction.user?.login, botLogins),
    )
    .map((reaction) => {
      const id = normalizeRestDatabaseId(reaction.id);
      if (!id || !isValidTimestampString(reaction.created_at)) {
        return null;
      }
      return {
        ...reactionIdentity(reaction),
        id,
      };
    })
    .filter(Boolean);

  matches.sort((left, right) => {
    const byCreatedAt = Date.parse(right.createdAt) - Date.parse(left.createdAt);
    if (byCreatedAt !== 0) {
      return byCreatedAt;
    }
    const leftId = BigInt(left.id);
    const rightId = BigInt(right.id);
    return rightId > leftId ? 1 : rightId < leftId ? -1 : 0;
  });

  return matches[0] || null;
}

export function selectLatestCodexCompletionComment(comments, botLogins = DEFAULT_CODEX_BOT_LOGINS) {
  const matches = comments
    .filter((comment) => isCodexCompletionComment(comment, botLogins))
    .map(issueCommentIdentity)
    .filter((identity) =>
      isValidTimestampString(identity.carrierCreatedAt) &&
      isValidTimestampString(identity.carrierUpdatedAt) &&
      parseTimestamp(identity.carrierUpdatedAt, "Codex issue comment revision time") >=
        parseTimestamp(identity.carrierCreatedAt, "Codex issue comment creation time"),
    );

  matches.sort((left, right) => {
    const byCreatedAt = parseTimestamp(right.createdAt, "Codex issue comment revision time") -
      parseTimestamp(left.createdAt, "Codex issue comment revision time");
    if (byCreatedAt !== 0) {
      return byCreatedAt;
    }
    return Number(right.id) - Number(left.id);
  });

  return matches[0] || null;
}

export function isCodexCompletionComment(comment, botLogins = DEFAULT_CODEX_BOT_LOGINS) {
  if (!isCodexBot(comment?.user?.login, botLogins)) {
    return false;
  }

  return /^Codex Review\s*:/i.test(String(comment.body || "").trim());
}

export function sameReactionIdentity(left, right) {
  if (!left || !right) {
    return !left && !right;
  }
  return String(left.id) === String(right.id) && left.createdAt === right.createdAt;
}

export function sameIssueCommentIdentity(left, right) {
  if (!left || !right) {
    return !left && !right;
  }
  return String(left.id) === String(right.id) && left.createdAt === right.createdAt;
}

export function activeMarkerIsObsolete(activeMarker, statusHead) {
  return Boolean(activeMarker?.headSha && statusHead && activeMarker.headSha !== statusHead);
}

export function hasNewPlusOneTransition(baselinePlusOne, currentPlusOne, markerCreatedAt) {
  if (!currentPlusOne) {
    return false;
  }

  const currentCreatedAt = parseTimestamp(currentPlusOne.createdAt, "Codex +1 reaction creation time");
  const markerCreated = parseTimestamp(markerCreatedAt, "marker creation time");
  if (currentCreatedAt < markerCreated) {
    return false;
  }

  return !sameReactionIdentity(baselinePlusOne, currentPlusOne);
}

export function hasNewEyesTransition(baselineEyes, currentEyes, markerCreatedAt) {
  if (!currentEyes) {
    return false;
  }

  const currentCreatedAt = parseTimestamp(currentEyes.createdAt, "Codex eyes reaction creation time");
  const markerCreated = parseTimestamp(markerCreatedAt, "marker creation time");
  if (currentCreatedAt < markerCreated) {
    return false;
  }

  return !sameReactionIdentity(baselineEyes, currentEyes);
}

export function markerCanAcceptAckSignal(activeMarker) {
  return activeMarker?.state === "waiting_ack";
}

export function hasNewCompletionComment(
  baselineComment,
  currentComment,
  markerCreatedAt,
  { bufferSeconds = 0 } = {},
) {
  if (!currentComment) {
    return false;
  }

  const currentCreatedAt = parseTimestamp(currentComment.createdAt, "Codex completion comment creation time");
  const markerCreated = parseTimestamp(markerCreatedAt, "marker creation time");
  const minimumCreatedAt = markerCreated + Math.max(0, Number(bufferSeconds) || 0) * 1000;
  if (currentCreatedAt <= markerCreated || currentCreatedAt < minimumCreatedAt) {
    return false;
  }

  return !sameIssueCommentIdentity(baselineComment, currentComment);
}

export function hasNewReviewTransition(baselineReview, currentReview, markerCreatedAt) {
  if (!currentReview) {
    return false;
  }
  const submittedAt = parseTimestamp(currentReview.submittedAt, "Codex review submission time");
  const markerCreated = parseTimestamp(markerCreatedAt, "marker creation time");
  if (submittedAt <= markerCreated) {
    return false;
  }
  if (!baselineReview) {
    return true;
  }
  return String(baselineReview.id) !== String(currentReview.id) ||
    baselineReview.submittedAt !== currentReview.submittedAt;
}

export function markerAckTimeoutSecondsForHistory(history, headSha, baseSeconds, maxSeconds) {
  let timeoutSeconds = baseSeconds;
  for (const marker of [...(history || [])].reverse()) {
    if (marker.headSha !== headSha || (marker.outcome || marker.state) !== "missed_ack") {
      break;
    }
    timeoutSeconds = Math.min(timeoutSeconds * 2, maxSeconds);
  }
  return timeoutSeconds;
}

export function normalizeMarkerAckTimeoutSeconds({
  markerTimeoutSeconds,
  markerAckTimeoutSeconds,
  markerAckTimeoutMaxSeconds,
}) {
  const effectiveMaxSeconds = Math.min(markerAckTimeoutMaxSeconds, markerTimeoutSeconds);
  return {
    markerAckTimeoutSeconds: Math.min(markerAckTimeoutSeconds, effectiveMaxSeconds),
    markerAckTimeoutMaxSeconds: effectiveMaxSeconds,
  };
}

export function activeMarkerAckTimedOut(activeMarker, nowMs, fallbackAckTimeoutSeconds) {
  if (!activeMarker || activeMarker.state !== "waiting_ack") {
    return false;
  }

  const ackTimeoutSeconds = activeMarker.ackTimeoutSeconds || fallbackAckTimeoutSeconds;
  const markerAgeMs = nowMs - parseTimestamp(activeMarker.createdAt, "marker creation time");
  return markerAgeMs >= ackTimeoutSeconds * 1000;
}

export function markerTimeoutOutcome(activeMarker, nowMs = Date.now()) {
  if (activeMarker.maxWaitDeadlineAt && nowMs >= parseTimestamp(activeMarker.maxWaitDeadlineAt, "max wait deadline")) {
    return "max_wait";
  }
  if (
    activeMarker.state === "waiting_ack" &&
    activeMarker.ackDeadlineAt &&
    nowMs >= parseTimestamp(activeMarker.ackDeadlineAt, "marker ack deadline") &&
    (!activeMarker.nextRetryAt || nowMs >= parseTimestamp(activeMarker.nextRetryAt, "marker retry deadline"))
  ) {
    return "missed_ack";
  }
  if (
    activeMarker.state === "waiting_result" &&
    activeMarker.resultDeadlineAt &&
    nowMs >= parseTimestamp(activeMarker.resultDeadlineAt, "marker result deadline")
  ) {
    return "stalled";
  }
  return null;
}

export function codexAutoReviewLooksOngoing(reactions) {
  return Boolean(reactions.eyes);
}

export function decideBootstrapProgress({ startedAt, nowMs, graceSeconds, reactions }) {
  const graceEndsAt = addSeconds(startedAt, graceSeconds);
  const graceOpen = nowMs < parseTimestamp(graceEndsAt, "bootstrap grace deadline");
  const autoReviewLooksOngoing = codexAutoReviewLooksOngoing(reactions);

  if (graceOpen) {
    return {
      status: "open",
      startedAt,
      graceEndsAt,
      autoReviewLooksOngoing,
    };
  }

  return {
    status: "closed",
    startedAt,
    graceEndsAt,
    closedAt: isoNow(nowMs),
    closeReason: autoReviewLooksOngoing ? "bootstrap_superseded_ongoing" : "bootstrap_quiet",
    autoReviewLooksOngoing,
  };
}

export function collectCurrentHeadCodexFindings(
  reviewComments,
  reviews,
  headSha,
  botLogins = DEFAULT_CODEX_BOT_LOGINS,
  reviewThreads = [],
) {
  const reviewThreadByCommentId = buildReviewThreadIndex(reviewThreads);
  const comments = reviewComments.filter((comment) =>
    isCurrentHeadCodexInlineFinding(comment, headSha, botLogins, reviewThreadByCommentId),
  );

  const reviewBodyFindings = reviews
    .filter((review) => isCurrentHeadCodexReviewBodyFinding(review, headSha, botLogins))
    .map((review) => ({
      id: String(review.id),
      sample: codexReviewBodyFindingSample(review.body || "", headSha) ||
        `review ${review.id}`,
    }));

  const samples = [
    ...comments.map((comment) => {
      const location = [comment.path, comment.line || comment.original_line]
        .filter((part) => part !== null && part !== undefined)
        .join(":");
      return location || `review comment ${comment.id}`;
    }),
    ...reviewBodyFindings.map((finding) => finding.sample),
  ].slice(0, 3);

  const ids = [
    ...comments.map((comment) => String(comment.id)),
    ...reviewBodyFindings.map((finding) => `review:${finding.id}`),
  ];

  return {
    count: ids.length,
    ids,
    samples,
  };
}

export function buildReviewThreadIndex(reviewThreads = []) {
  const byCommentId = new Map();
  for (const thread of reviewThreads || []) {
    const comments = thread.comments?.nodes || [];
    for (const comment of comments) {
      const databaseId = normalizeGraphqlDatabaseId(comment.fullDatabaseId);
      if (databaseId) {
        byCommentId.set(databaseId, thread);
      }
    }
  }
  return byCommentId;
}

export function isCurrentHeadCodexInlineFinding(
  comment,
  headSha,
  botLogins = DEFAULT_CODEX_BOT_LOGINS,
  reviewThreadByCommentId = new Map(),
) {
  if (!isCodexBot(comment.user?.login, botLogins)) {
    return false;
  }
  if (comment.commit_id !== headSha && comment.original_commit_id !== headSha) {
    return false;
  }

  const thread = reviewThreadByCommentId.get(String(comment.id));
  if (thread?.isResolved) {
    return false;
  }

  return true;
}

export function isCurrentHeadCodexReviewBodyFinding(
  review,
  headSha,
  botLogins = DEFAULT_CODEX_BOT_LOGINS,
) {
  if (!isCodexBot(review.user?.login, botLogins)) {
    return false;
  }
  if (review.state !== "COMMENTED") {
    return false;
  }
  if (review.commit_id !== headSha) {
    return false;
  }

  const body = review.body || "";
  return body.includes("### 💡 Codex Review") && Boolean(codexReviewBodyFindingSample(body, headSha));
}

export function codexReviewBodyFindingSample(body, headSha) {
  const blobPattern = new RegExp(
    `/blob/${escapeRegExp(headSha)}/([^\\s)#]+)#L(\\d+)(?:-L\\d+)?`,
  );
  const match = body.match(blobPattern);
  if (!match) {
    return null;
  }

  const path = safeDecodeURIComponent(match[1]);
  const line = match[2];
  return `${path}:${line}`;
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

function compareProviderArtifactIds(left, right) {
  if (
    !/^[1-9][0-9]*$/.test(String(left)) ||
    !/^[1-9][0-9]*$/.test(String(right))
  ) {
    throw new Error("Codex provider artifacts cannot be ordered without canonical numeric ids");
  }
  return Number(left) - Number(right);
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

function skipBlankLines(lines, startIndex) {
  let index = startIndex;
  while (index < lines.length && lines[index].trim() === "") {
    index += 1;
  }
  return index;
}

function officialIssueCommentCleanDisclosureHasClosedGrammar(value) {
  const lines = value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim());
  const first = skipBlankLines(lines, 0);
  const last = (() => {
    let index = lines.length - 1;
    while (index >= first && lines[index] === "") {
      index -= 1;
    }
    return index;
  })();
  if (first > last) {
    return false;
  }

  const block = lines.slice(first, last + 1);
  if (
    block[0] !== "<details>" &&
    !/^<details>[ \t]*<summary>.*<\/summary>(?:[ \t]*<br[ \t]*\/?>)?$/u.test(block[0])
  ) {
    return false;
  }
  if (block.at(-1) !== "</details>") {
    return false;
  }

  const tagTokens = block.join("\n").match(/<\/?[A-Za-z][^>]*>/g) || [];
  const allowedTags = new Set([
    "<details>",
    "</details>",
    "<summary>",
    "</summary>",
    "<br>",
    "<br/>",
    "<br />",
  ]);
  if (
    tagTokens.some((tag) => !allowedTags.has(tag)) ||
    tagTokens.filter((tag) => tag === "<details>").length !== 1 ||
    tagTokens.filter((tag) => tag === "</details>").length !== 1 ||
    tagTokens.filter((tag) => tag === "<summary>").length !== 1 ||
    tagTokens.filter((tag) => tag === "</summary>").length !== 1 ||
    tagTokens.filter((tag) => tag.startsWith("<br")).length > 1
  ) {
    return false;
  }

  let contentStart;
  if (block[0] === "<details>") {
    const summaryIndex = skipBlankLines(block, 1);
    if (!isOfficialCodexDisclosureSummaryLine(block[summaryIndex] || "")) {
      return false;
    }
    contentStart = summaryIndex + 1;
    if (!block[summaryIndex].includes("<br")) {
      contentStart = skipBlankLines(block, contentStart);
      if (isDisclosureBreakLine(block[contentStart] || "")) {
        contentStart += 1;
      }
    }
  } else {
    const openingSummary = block[0].slice("<details>".length).trim();
    if (!isOfficialCodexDisclosureSummaryLine(openingSummary)) {
      return false;
    }
    contentStart = 1;
    if (!openingSummary.includes("<br")) {
      contentStart = skipBlankLines(block, contentStart);
      if (isDisclosureBreakLine(block[contentStart] || "")) {
        contentStart += 1;
      }
    }
  }

  const content = block
    .slice(contentStart, -1)
    .filter((line) => line !== "");
  if (
    content.some((line) => line.startsWith(">") || /^(?:`{3,}|~{3,})/.test(line)) ||
    content.length !== 6
  ) {
    return false;
  }

  const setupLines = new Set([
    "Codex has been enabled to automatically review pull requests in this repo. Reviews are triggered when you",
    "[Your team has set up Codex to review pull requests in this repo](https://chatgpt.com/codex/cloud/settings/general). Reviews are triggered when you",
  ]);
  const callToActionLines = new Set([
    'When you [sign up for Codex through ChatGPT](https://openai.com/codex), Codex can also answer questions or update the PR, like "@codex address that feedback".',
    'Codex can also answer questions or update the PR. Try commenting "@codex address that feedback".',
  ]);
  return (
    setupLines.has(content[0]) &&
    content[1] === "- Open a pull request for review" &&
    content[2] === "- Mark a draft as ready" &&
    content[3] === '- Comment "@codex review".' &&
    content[4] === "If Codex has suggestions, it will comment; otherwise it will react with 👍." &&
    callToActionLines.has(content[5])
  );
}

function isOfficialCodexDisclosureSummaryLine(line) {
  return /^<summary>[ \t]*(?:ℹ(?:️)?[ \t]*)?About Codex in GitHub[ \t]*<\/summary>(?:[ \t]*<br[ \t]*\/?>)?$/u.test(line);
}

function isOfficialCodexSecurityDisclosureSummaryLine(line) {
  return /^<summary>[ \t]*(?:ℹ(?:️)?[ \t]*)?About Codex security reviews in GitHub[ \t]*<\/summary>(?:[ \t]*<br[ \t]*\/?>)?$/u.test(line);
}

function officialSecurityReviewDisclosureHasClosedGrammar(value) {
  const lines = value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim());
  const first = skipBlankLines(lines, 0);
  const last = (() => {
    let index = lines.length - 1;
    while (index >= first && lines[index] === "") {
      index -= 1;
    }
    return index;
  })();
  if (first > last) {
    return false;
  }

  const block = lines.slice(first, last + 1);
  if (
    block[0] !== "<details>" &&
    !/^<details>[ \t]*<summary>.*<\/summary>(?:[ \t]*<br[ \t]*\/?>)?$/u.test(block[0])
  ) {
    return false;
  }
  if (block.at(-1) !== "</details>") {
    return false;
  }

  const tagTokens = block.join("\n").match(/<\/?[A-Za-z][^>]*>/g) || [];
  const allowedTags = new Set([
    "<details>",
    "</details>",
    "<summary>",
    "</summary>",
    "<br>",
    "<br/>",
    "<br />",
  ]);
  if (
    tagTokens.some((tag) => !allowedTags.has(tag)) ||
    tagTokens.filter((tag) => tag === "<details>").length !== 1 ||
    tagTokens.filter((tag) => tag === "</details>").length !== 1 ||
    tagTokens.filter((tag) => tag === "<summary>").length !== 1 ||
    tagTokens.filter((tag) => tag === "</summary>").length !== 1 ||
    tagTokens.filter((tag) => tag.startsWith("<br")).length > 1
  ) {
    return false;
  }

  let contentStart;
  if (block[0] === "<details>") {
    const summaryIndex = skipBlankLines(block, 1);
    if (!isOfficialCodexSecurityDisclosureSummaryLine(block[summaryIndex] || "")) {
      return false;
    }
    contentStart = summaryIndex + 1;
    if (!block[summaryIndex].includes("<br")) {
      contentStart = skipBlankLines(block, contentStart);
      if (isDisclosureBreakLine(block[contentStart] || "")) {
        contentStart += 1;
      }
    }
  } else {
    const openingSummary = block[0].slice("<details>".length).trim();
    if (!isOfficialCodexSecurityDisclosureSummaryLine(openingSummary)) {
      return false;
    }
    contentStart = 1;
    if (!openingSummary.includes("<br")) {
      contentStart = skipBlankLines(block, contentStart);
      if (isDisclosureBreakLine(block[contentStart] || "")) {
        contentStart += 1;
      }
    }
  }

  const content = block
    .slice(contentStart, -1)
    .filter((line) => line !== "");
  if (
    content.some((line) => line.startsWith(">") || /^(?:`{3,}|~{3,})/.test(line)) ||
    content.length !== 4
  ) {
    return false;
  }

  const optInLines = new Set([
    '- A regular code review gets triggered (for example, "@codex review" or when a PR is opened), and you’re opted in so security review runs alongside code review',
    '- A regular code review gets triggered (for example, "@codex review" or when a PR is opened), and you\'re opted in so security review runs alongside code review',
  ]);
  return (
    content[0] === "This is an experimental Codex feature. Security reviews are triggered when:" &&
    content[1] === '- You comment "@codex security review"' &&
    optInLines.has(content[2]) &&
    content[3] === "Once complete, Codex will leave suggestions, or a comment if no findings are found."
  );
}

function isDisclosureBreakLine(line) {
  return /^<br[ \t]*\/?>$/u.test(line);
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

export function summarizeFindingsForState(findings = {}) {
  const ids = Array.isArray(findings?.ids)
    ? findings.ids.map((id) => String(id))
    : [];
  const sortedIds = [...ids].sort();
  const digest = createHash("sha256");
  digest.update("codex-review-gate-finding-ids-v1\0");
  for (const id of sortedIds) {
    digest.update(`${Buffer.byteLength(id, "utf8")}:`);
    digest.update(id);
    digest.update("\0");
  }

  return {
    count: ids.length,
    sampleIds: sortedIds
      .slice(0, MAX_FINDING_ID_SAMPLES)
      .map((id) => truncate(id, MAX_FINDING_ID_SAMPLE_CODE_UNITS)),
    idDigest: `sha256:${digest.digest("hex")}`,
  };
}

export function createInitialState({ now, statusHead, runUrl, reactions, findings }) {
  return normalizeState({
    version: STATE_VERSION,
    createdAt: now,
    updatedAt: now,
    statusHead,
    bootstrap: {
      status: "open",
      startedAt: now,
      baseline: reactions,
      currentHeadFindings: summarizeFindingsForState(findings),
    },
    activeMarker: null,
    history: [],
    lastStatus: {
      headSha: statusHead,
      state: "pending",
      updatedAt: now,
      runUrl,
    },
  });
}

export function stateFromRecoveredMarkerComment({
  markerComment,
  marker,
  now,
  statusHead,
  runUrl,
  reactions,
  findings,
}) {
  const recoveredMarker = {
    ...marker,
    id: String(markerComment.id),
    url: markerComment.html_url || marker.url || null,
    createdAt: markerComment.created_at || marker.createdAt,
    state: "state_lost",
    outcome: "state_lost",
    closedAt: now,
    recoveryReason: "missing_state_comment",
  };

  return normalizeState({
    version: STATE_VERSION,
    createdAt: now,
    updatedAt: now,
    statusHead,
    bootstrap: {
      status: "closed",
      startedAt: now,
      closedAt: now,
      closeReason: "state_lost_recovery",
      baseline: reactions || { plusOne: null, eyes: null },
      currentHeadFindings: summarizeFindingsForState(findings),
    },
    activeMarker: null,
    history: [recoveredMarker],
    lastStatus: {
      headSha: statusHead,
      state: "pending",
      updatedAt: now,
      runUrl,
    },
  });
}

export function stateNeedsFreshMarkerAfterRecovery(state) {
  if (state?.activeMarker) {
    return false;
  }

  const history = state?.history || [];
  const latest = history[history.length - 1];
  return latest?.outcome === "state_lost";
}

export function stateNeedsFreshMarkerAfterMissingMarker(state, statusHead) {
  if (!state || state.activeMarker || !statusHead || state.statusHead !== statusHead) {
    return false;
  }
  if (state.lastStatus?.headSha !== statusHead || state.lastStatus?.state !== "pending") {
    return false;
  }

  const latestForHead = [...(state.history || [])]
    .reverse()
    .find((marker) => marker.headSha === statusHead);
  if (!latestForHead) {
    return true;
  }

  return new Set(["missed_ack", "stalled"]).has(latestForHead.outcome || latestForHead.state);
}

export function normalizeState(state) {
  const history = (state.history || [])
    .slice(-20)
    .map(normalizeFindingAuditContainer);
  return {
    ...state,
    version: STATE_VERSION,
    bootstrap: normalizeFindingAuditContainer(state.bootstrap),
    activeMarker: normalizeFindingAuditContainer(state.activeMarker),
    history,
  };
}

function normalizeFindingAuditContainer(container) {
  if (!container || typeof container !== "object" || Array.isArray(container)) {
    return container;
  }

  const normalized = { ...container };
  let findingSummary = null;
  if (Array.isArray(container.currentHeadFindingIds)) {
    findingSummary = summarizeFindingsForState({
      count: container.currentHeadFindingIds.length,
      ids: container.currentHeadFindingIds,
    });
  } else if (container.currentHeadFindings) {
    findingSummary = normalizePersistedFindingSummary(container.currentHeadFindings);
  }
  delete normalized.currentHeadFindingIds;
  if (findingSummary) {
    normalized.currentHeadFindings = findingSummary;
  } else {
    delete normalized.currentHeadFindings;
  }
  if (Array.isArray(normalized.rejectedRecoveryCompletions)) {
    normalized.rejectedRecoveryCompletions =
      normalized.rejectedRecoveryCompletions.slice(-20);
  }
  return normalized;
}

function normalizePersistedFindingSummary(summary) {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
    return null;
  }
  const count = Number(summary.count);
  if (!Number.isSafeInteger(count) || count < 0) {
    return null;
  }
  const sampleIds = Array.isArray(summary.sampleIds)
    ? summary.sampleIds
        .slice(0, MAX_FINDING_ID_SAMPLES)
        .map((id) => truncate(String(id), MAX_FINDING_ID_SAMPLE_CODE_UNITS))
    : [];
  const idDigest = /^sha256:[0-9a-f]{64}$/i.test(String(summary.idDigest || ""))
    ? String(summary.idDigest).toLowerCase()
    : null;

  return {
    count,
    sampleIds,
    idDigest,
  };
}

export function closeActiveMarker(state, outcome, now, extra = {}) {
  if (!state.activeMarker) {
    return normalizeState(state);
  }

  const closedMarker = {
    ...state.activeMarker,
    state: outcome,
    outcome,
    closedAt: now,
    ...extra,
  };

  return normalizeState({
    ...state,
    updatedAt: now,
    activeMarker: null,
    history: [...(state.history || []), closedMarker],
  });
}

export function reconcileStateWithMarkerComment(state, markerComment, now) {
  const marker = markerComment ? markerFromComment(markerComment) : null;
  if (!marker || stateKnowsMarker(state, marker.id)) {
    return { state, changed: false };
  }

  if (state.activeMarker) {
    throw new GateFailure(
      "error",
      MARKER_STATE_CONFLICT_DESCRIPTION,
      `Found trusted marker ${marker.id}, but state already tracks marker ${state.activeMarker.id}.`,
    );
  }

  return {
    changed: true,
    state: normalizeState({
      ...state,
      updatedAt: now,
      activeMarker: {
        ...marker,
        state: marker.state || "waiting_ack",
      },
    }),
  };
}

export function stateKnowsMarker(state, markerId) {
  if (!markerId) {
    return false;
  }
  if (String(state.activeMarker?.id || "") === String(markerId)) {
    return true;
  }
  return (state.history || []).some((marker) => String(marker.id || "") === String(markerId));
}

export function updateStateForStatus(state, { now, statusHead, runUrl, status }) {
  return normalizeState({
    ...state,
    updatedAt: now,
    statusHead,
    lastStatus: {
      headSha: statusHead,
      state: status,
      updatedAt: now,
      runUrl,
    },
  });
}

export function buildStateCommentBody(state) {
  const normalizedState = normalizeState(state);
  const active = state.activeMarker;
  const summary = [
    "codex/review-gate state",
    "",
    `- head: \`${state.statusHead || "unknown"}\``,
    `- marker: \`${active ? `${active.state || "waiting"} for ${active.headSha}` : "none"}\``,
    `- updated: \`${state.updatedAt || "unknown"}\``,
  ];

  const body =
    `${summary.join("\n")}\n\n${buildHiddenJson(STATE_MARKER, normalizedState)}`;
  const byteLength = Buffer.byteLength(body, "utf8");
  if (byteLength > MAX_STATE_COMMENT_BYTES) {
    throw new Error(
      `codex/review-gate state comment is ${byteLength} bytes; ` +
        `the maximum is ${MAX_STATE_COMMENT_BYTES}`,
    );
  }
  return body;
}

export function parseStateCommentBody(body) {
  const parsed = parseHiddenJson(body, STATE_MARKER);
  if (!persistedAuditStateHasValidShape(parsed)) {
    return null;
  }
  try {
    return normalizeState(parsed);
  } catch {
    return null;
  }
}

function persistedAuditStateHasValidShape(state) {
  if (
    !isPlainRecord(state) ||
    state.version !== STATE_VERSION ||
    !isValidTimestampString(state.createdAt) ||
    !isValidTimestampString(state.updatedAt) ||
    !isNonEmptyString(state.statusHead) ||
    !Array.isArray(state.history) ||
    !state.history.every(persistedClosedMarkerHasValidShape) ||
    !Object.hasOwn(state, "activeMarker")
  ) {
    return false;
  }
  if (
    state.bootstrap !== undefined &&
    state.bootstrap !== null &&
    (
      !isPlainRecord(state.bootstrap) ||
      !AUDIT_BOOTSTRAP_STATES.has(state.bootstrap.status)
    )
  ) {
    return false;
  }
  if (
    state.lastStatus !== undefined &&
    state.lastStatus !== null &&
    !persistedLastStatusHasValidShape(state.lastStatus)
  ) {
    return false;
  }
  if (
    state.headStartedAt !== undefined &&
    state.headStartedAt !== null &&
    !isValidTimestampString(state.headStartedAt)
  ) {
    return false;
  }
  return (
    state.activeMarker === null ||
    persistedActiveMarkerHasValidShape(state.activeMarker)
  );
}

function persistedActiveMarkerHasValidShape(marker) {
  return Boolean(
    isPlainRecord(marker) &&
      persistedMarkerIdentityHasValidShape(marker) &&
      isNonEmptyString(marker.headSha) &&
      isValidTimestampString(marker.createdAt) &&
      isPlainRecord(marker.baseline) &&
      persistedMarkerSchedulingFieldsHaveValidShape(marker) &&
      ACTIVE_MARKER_STATES.has(marker.state) &&
      (marker.outcome === undefined || marker.outcome === null),
  );
}

function persistedClosedMarkerHasValidShape(marker) {
  return Boolean(
    isPlainRecord(marker) &&
      persistedMarkerIdentityHasValidShape(marker) &&
      isNonEmptyString(marker.headSha) &&
      isValidTimestampString(marker.createdAt) &&
      isPlainRecord(marker.baseline) &&
      persistedMarkerSchedulingFieldsHaveValidShape(marker) &&
      CLOSED_MARKER_OUTCOMES.has(marker.outcome) &&
      marker.state === marker.outcome,
  );
}

function persistedMarkerSchedulingFieldsHaveValidShape(marker) {
  const timestampFields = [
    "ackDeadlineAt",
    "resultDeadlineAt",
    "nextRetryAt",
    "headStartedAt",
    "maxWaitDeadlineAt",
    "closedAt",
  ];
  if (
    !timestampFields.every(
      (field) =>
        marker[field] === undefined ||
        marker[field] === null ||
        isValidTimestampString(marker[field]),
    )
  ) {
    return false;
  }
  if (
    marker.version !== undefined &&
    marker.version !== null &&
    marker.version !== STATE_VERSION
  ) {
    return false;
  }
  if (
    marker.attempt !== undefined &&
    marker.attempt !== null &&
    (!Number.isSafeInteger(marker.attempt) || marker.attempt <= 0)
  ) {
    return false;
  }
  if (
    marker.ackTimeoutSeconds !== undefined &&
    marker.ackTimeoutSeconds !== null &&
    (
      !Number.isFinite(marker.ackTimeoutSeconds) ||
      marker.ackTimeoutSeconds <= 0 ||
      marker.ackTimeoutSeconds > Number.MAX_SAFE_INTEGER / 1000
    )
  ) {
    return false;
  }
  if (
    marker.timedOutAfterSeconds !== undefined &&
    marker.timedOutAfterSeconds !== null &&
    (
      !Number.isFinite(marker.timedOutAfterSeconds) ||
      marker.timedOutAfterSeconds < 0 ||
      marker.timedOutAfterSeconds > Number.MAX_SAFE_INTEGER / 1000
    )
  ) {
    return false;
  }
  return true;
}

function persistedMarkerIdentityHasValidShape(marker) {
  return (
    (typeof marker?.id === "string" && marker.id.trim().length > 0) ||
    (Number.isSafeInteger(marker?.id) && marker.id > 0)
  );
}

function persistedLastStatusHasValidShape(lastStatus) {
  return Boolean(
    isPlainRecord(lastStatus) &&
      isNonEmptyString(lastStatus.headSha) &&
      AUDIT_STATUS_STATES.has(lastStatus.state) &&
      isValidTimestampString(lastStatus.updatedAt),
  );
}

function isPlainRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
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

export function buildMarkerCommentBody(marker) {
  const hidden = {
    version: STATE_VERSION,
    headSha: marker.headSha,
    runUrl: marker.runUrl,
    runId: marker.runId,
    runAttempt: marker.runAttempt,
    attempt: marker.attempt,
    baseline: marker.baseline,
    state: marker.state || "waiting_ack",
  };

  if (marker.ackTimeoutSeconds !== undefined) {
    hidden.ackTimeoutSeconds = marker.ackTimeoutSeconds;
  }
  for (const key of ["ackDeadlineAt", "resultDeadlineAt", "nextRetryAt", "headStartedAt", "maxWaitDeadlineAt"]) {
    if (marker[key] !== undefined) {
      hidden[key] = marker[key];
    }
  }

  return ["@codex review", "", buildHiddenJson(MARKER_COMMENT, hidden)].join("\n");
}

export function parseMarkerCommentBody(body) {
  const parsed = parseHiddenJson(body, MARKER_COMMENT);
  if (
    !isPlainRecord(parsed) ||
    parsed.version !== STATE_VERSION ||
    !isNonEmptyString(parsed.headSha) ||
    !isPlainRecord(parsed.baseline) ||
    !MARKER_COMMENT_STATES.has(parsed.state) ||
    !persistedMarkerSchedulingFieldsHaveValidShape(parsed)
  ) {
    return null;
  }
  return parsed;
}

export function findLatestTrustedStateComment(comments, trustedLogins = DEFAULT_TRUSTED_COMMENT_LOGINS) {
  return [...comments]
    .reverse()
    .find((comment) =>
      isTrustedCommentAuthor(comment.user?.login, trustedLogins) &&
      Boolean(parseStateCommentBody(comment.body || "")),
    ) || null;
}

export function findLatestTrustedMarkerComment(comments, trustedLogins = DEFAULT_TRUSTED_COMMENT_LOGINS) {
  const latestMarkerShapedComment = [...comments]
    .reverse()
    .find((comment) =>
      isTrustedCommentAuthor(comment.user?.login, trustedLogins) &&
      markerCommentBodyHasControlEnvelope(comment.body || ""),
    ) || null;
  return latestMarkerShapedComment &&
    markerFromComment(latestMarkerShapedComment)
    ? latestMarkerShapedComment
    : null;
}

export function markerFromComment(comment) {
  const marker = parseMarkerCommentBody(comment.body || "");
  if (
    !marker ||
    !persistedMarkerIdentityHasValidShape(comment) ||
    !isValidTimestampString(comment.created_at)
  ) {
    return null;
  }
  return {
    ...marker,
    id: String(comment.id),
    url: comment.html_url || null,
    createdAt: comment.created_at,
  };
}

export function buildHiddenJson(marker, value) {
  return `<!-- ${marker}\n${JSON.stringify(value, null, 2)}\n-->`;
}

export function parseHiddenJson(body, marker) {
  const pattern = new RegExp(`<!--\\s*${escapeRegExp(marker)}\\s*\\n([\\s\\S]*?)\\n\\s*-->`);
  const match = body.match(pattern);
  if (!match) {
    return null;
  }
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function markerCommentBodyHasControlEnvelope(body) {
  const pattern = new RegExp(
    `<!--\\s*${escapeRegExp(MARKER_COMMENT)}(?:\\s|$)`,
  );
  return pattern.test(String(body || ""));
}

export function parseTimestamp(value, description) {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`invalid ${description}: ${value}`);
  }
  return parsed;
}

export function isoNow(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

export function addSeconds(isoTimestamp, seconds) {
  return new Date(parseTimestamp(isoTimestamp, "timestamp") + seconds * 1000).toISOString();
}

export function truncate(value, maxLength) {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 3)}...`;
}

export function parseJsonResponseText(text, description) {
  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new NonJsonResponseError(description, text);
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
