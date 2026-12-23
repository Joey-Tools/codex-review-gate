export const CODEX_REVIEW_RECEIPT_ENVELOPE_V1 = "<!-- codex-review-receipt:v1 -->";

const DISCLOSURE_ALLOWED_TAGS = new Set([
  "<details>",
  "</details>",
  "<summary>",
  "</summary>",
  "<br>",
  "<br/>",
  "<br />",
]);

const CODE_REVIEW_DISCLOSURE_TEMPLATE = Object.freeze({
  summaryPattern:
    /^<summary>[ \t]*(?:ℹ(?:️)?[ \t]*)?About Codex in GitHub[ \t]*<\/summary>(?:[ \t]*<br[ \t]*\/?>)?$/u,
  expectedLineCounts: new Set([5, 6]),
  validateLines(content) {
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
      (content.length === 5 || callToActionLines.has(content[5]))
    );
  },
});

const SECURITY_REVIEW_DISCLOSURE_TEMPLATE = Object.freeze({
  summaryPattern:
    /^<summary>[ \t]*(?:ℹ(?:️)?[ \t]*)?About Codex security reviews in GitHub[ \t]*<\/summary>(?:[ \t]*<br[ \t]*\/?>)?$/u,
  expectedLineCount: 4,
  validateLines(content) {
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
  },
});

export const CODE_REVIEW_INLINE_PARENT_TEMPLATE = Object.freeze({
  headings: new Set(["### 💡 Codex Review"]),
  lead: "Here are some automated review suggestions for this pull request.",
  disclosure: CODE_REVIEW_DISCLOSURE_TEMPLATE,
});

export const SECURITY_REVIEW_INLINE_PARENT_TEMPLATE = Object.freeze({
  headings: new Set([
    "### 🛡️ Codex Security Review · _Automatically triggered_",
    "### 🛡️ Codex Security Review",
  ]),
  lead: "Here are some automated security review suggestions for this pull request.",
  disclosure: SECURITY_REVIEW_DISCLOSURE_TEMPLATE,
});

export const SECURITY_REVIEW_CLEAN_COMMENT_TEMPLATE = Object.freeze({
  headings: SECURITY_REVIEW_INLINE_PARENT_TEMPLATE.headings,
  lead: "Security review completed. No security issues were found in this pull request.",
  reportLinkPattern:
    /^\[View security finding report\]\(https:\/\/chatgpt\.com\/codex\/cloud\/tasks\/task_[a-zA-Z0-9_]+\)$/u,
  reportNotice: "_Only the user who started this review can view the report in Codex._",
  disclosure: SECURITY_REVIEW_DISCLOSURE_TEMPLATE,
});

export function normalizeCodexCommentBody(body, { trim = true } = {}) {
  const source = String(body || "");
  return (trim ? source.trim() : source)
    .replace(/\r\n?|[\u000B\u000C\u0085\u2028\u2029]/g, "\n");
}

function htmlCommentEnd(body, start) {
  const close = body.indexOf("-->", start + 4);
  return close < 0 ? -1 : close + 3;
}

function indentationColumns(indentation) {
  let columns = 0;
  for (const character of indentation) {
    columns += character === "\t" ? 4 - (columns % 4) : 1;
  }
  return columns;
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
    if (indentationColumns(prefix) >= 4 || /^ {0,3}>/u.test(prefix)) return true;
  }
  return false;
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

export function stripBoundaryHtmlComments(body) {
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
      (/^[ \t]+$/u.test(indentation) && indentationColumns(indentation) >= 4)
    ) break;
    cursor = commentEnd;
  }
  if (cursor > 0) projected = projected.slice(cursor);

  let scanEnd = projected.trimEnd().length;
  let suffixStart = scanEnd;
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

export function unwrapKnownCodexReviewReceiptEnvelope(body) {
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

export function projectCodexTemplateBody(
  rawBody,
  {
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
    preserveRawTrimWithoutEnvelope = false,
  } = {},
) {
  const normalizedBody = allowBoundaryComments === true
    ? normalizeCodexCommentBody(rawBody, { trim: false })
    : (allowKnownReceiptEnvelope === true || !preserveRawTrimWithoutEnvelope)
      ? normalizeCodexCommentBody(rawBody)
      : String(rawBody || "").trim();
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

export function skipBlankLines(lines, startIndex) {
  let index = startIndex;
  while (index < lines.length && lines[index].trim() === "") {
    index += 1;
  }
  return index;
}

function isDisclosureBreakLine(line) {
  return /^<br[ \t]*\/?>$/u.test(line);
}

export function disclosureMatchesClosedTemplate(value, template) {
  const lines = String(value || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim());
  const first = skipBlankLines(lines, 0);
  let last = lines.length - 1;
  while (last >= first && lines[last] === "") {
    last -= 1;
  }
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
  if (
    tagTokens.some((tag) => !DISCLOSURE_ALLOWED_TAGS.has(tag)) ||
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
    if (!template.summaryPattern.test(block[summaryIndex] || "")) {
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
    if (!template.summaryPattern.test(openingSummary)) {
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
  const lineCountMatches = template.expectedLineCounts
    ? template.expectedLineCounts.has(content.length)
    : content.length === template.expectedLineCount;
  if (
    content.some((line) => line.startsWith(">") || /^(?:`{3,}|~{3,})/.test(line)) ||
    !lineCountMatches
  ) {
    return false;
  }
  return template.validateLines(content);
}

export function officialIssueCommentCleanDisclosureHasClosedGrammar(value) {
  return disclosureMatchesClosedTemplate(value, CODE_REVIEW_DISCLOSURE_TEMPLATE);
}

export function officialSecurityReviewDisclosureHasClosedGrammar(value) {
  return disclosureMatchesClosedTemplate(value, SECURITY_REVIEW_DISCLOSURE_TEMPLATE);
}

export function matchClosedInlineParentReviewTemplate(
  review,
  template,
  {
    allowShortCommitRefs = false,
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
  } = {},
) {
  if (review?.state !== "COMMENTED" || !/^[0-9a-f]{40}$/i.test(String(review?.commit_id || ""))) {
    return { matched: false, reasonCode: "invalid_state_or_commit" };
  }

  const { body, receiptEnvelopeWasUnwrapped } = projectCodexTemplateBody(review.body, {
    allowKnownReceiptEnvelope,
    allowBoundaryComments,
  });
  if (!body || body.length > 5_000) {
    return { matched: false, reasonCode: "invalid_body" };
  }

  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!template.headings.has(lines[0]) || lines[1] !== template.lead) {
    return { matched: false, reasonCode: "header_mismatch" };
  }

  const commitPattern = allowShortCommitRefs
    ? /^\*\*Reviewed commit:\*\* `([0-9a-f]{7,40})`$/i
    : /^\*\*Reviewed commit:\*\* `([0-9a-f]{10}|[0-9a-f]{40})`$/i;
  const parentCommit = review.commit_id.toLowerCase();
  const reviewedCommit = commitPattern.exec(lines[2] || "")?.[1]?.toLowerCase() || null;
  let disclosureStart = 2;
  if (reviewedCommit) {
    if (
      reviewedCommit.length === 40
        ? reviewedCommit !== parentCommit
        : !parentCommit.startsWith(reviewedCommit)
    ) {
      return { matched: false, reasonCode: "commit_mismatch" };
    }
    disclosureStart = 3;
  } else if (
    (!receiptEnvelopeWasUnwrapped && allowBoundaryComments !== true) ||
    lines.some((line) => /^\*\*Reviewed commit:\*\*/i.test(line))
  ) {
    return { matched: false, reasonCode: "missing_commit" };
  }

  if (!disclosureMatchesClosedTemplate(lines.slice(disclosureStart).join("\n"), template.disclosure)) {
    return { matched: false, reasonCode: "disclosure_mismatch" };
  }
  return { matched: true, headSha: parentCommit };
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

export function matchSecurityReviewCleanCommentTemplate(
  rawBody,
  {
    allowShortCommitRefs = false,
    allowKnownReceiptEnvelope = false,
    allowBoundaryComments = false,
    containsFindingSignals = () => false,
  } = {},
) {
  const { body, receiptEnvelopeWasUnwrapped } = projectCodexTemplateBody(rawBody, {
    allowKnownReceiptEnvelope,
    allowBoundaryComments,
  });
  if (!receiptEnvelopeWasUnwrapped) {
    return { matched: false, reasonCode: "missing_envelope" };
  }
  if (!body || body.length > 5_000 || containsFindingSignals(body)) {
    return { matched: false, reasonCode: "invalid_body" };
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
    SECURITY_REVIEW_CLEAN_COMMENT_TEMPLATE.headings.has(lines[0]) &&
    lines[1] === SECURITY_REVIEW_CLEAN_COMMENT_TEMPLATE.lead &&
    commitRef !== null &&
    SECURITY_REVIEW_CLEAN_COMMENT_TEMPLATE.reportLinkPattern.test(lines[3] || "") &&
    lines[4] === SECURITY_REVIEW_CLEAN_COMMENT_TEMPLATE.reportNotice &&
    disclosureMatchesClosedTemplate(
      lines.slice(5).join("\n"),
      SECURITY_REVIEW_CLEAN_COMMENT_TEMPLATE.disclosure,
    )
  ) {
    return { matched: true, commitRef };
  }
  return { matched: false, reasonCode: "template_mismatch" };
}
