import assert from "node:assert/strict";
import test from "node:test";

import {
  V2_OFFICIAL_CODEX_BOT_LOGIN,
  codexInlineParentReviewBodyHasClosedGrammar,
  isCodexSecurityReviewBody,
  isExactV2CodexProviderApp,
  isExactV2CodexProviderIdentity,
  isTrustedCodexRestUser,
  parseCodexIssueCommentArtifact,
  parseCodexIssueCommentTerminalHeading,
  parseCodexReviewArtifact,
  parseCodexSecurityIssueCommentArtifact,
  parseCodexSecurityReviewArtifact,
  projectCodexBodyForGrammar,
} from "../packages/action/src/core.mjs";

const FULL_SHA_A = "a".repeat(40);
const FULL_SHA_B = "b".repeat(40);
const CODEX_REVIEW_RECEIPT_ENVELOPE_V1 = "<!-- codex-review-receipt:v1 -->";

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

function officialCodexDisclosureWithoutCallToAction() {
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

  const withoutCtaFailure = parseCodexIssueCommentArtifact(
    liveCodexIssueComment(
      body.replace(
        officialCodexDisclosure(),
        officialCodexDisclosureWithoutCallToAction(),
      ),
    ),
    {
      owner: "owner",
      repo: "repo",
      allowKnownServiceFailure: true,
    },
  );
  assert.equal(withoutCtaFailure.kind, "provider-failure");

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
    officialCodexDisclosureWithoutCallToAction(),
    officialCodexDisclosureWithoutCallToAction()
      .replace(
        "[Your team has set up Codex to review pull requests in this repo](https://chatgpt.com/codex/cloud/settings/general). Reviews are triggered when you",
        "Codex has been enabled to automatically review pull requests in this repo. Reviews are triggered when you",
      ),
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
  for (const [tagline, commitRef] of [
    ["You're on a roll.", "1254eb63e7"],
    [":rocket:", "1254eb63e7"],
  ]) {
    const artifact = parseCodexIssueCommentArtifact(
      liveCodexIssueComment(
        codexReviewReceiptEnvelope([
          `Codex Review: Didn't find any major issues. ${tagline}`,
          "",
          `**Reviewed commit:** \`${commitRef}\``,
          "",
          officialCodexDisclosureWithoutCallToAction(),
        ].join("\n")),
      ),
      {
        owner: "owner",
        repo: "repo",
        allowShortCommitRefs: true,
        allowKnownReceiptEnvelope: true,
        allowBoundaryComments: true,
      },
    );
    assert.equal(artifact.kind, "clean", tagline);
    assert.equal(artifact.commitRef, commitRef, tagline);
    assert.deepEqual(artifact.parseDiagnostics, {
      profile: "top-level-clean-issue-comment-v2",
      stage: "complete",
      reasonCode: "accepted",
      disclosureProfile: "official-codex-disclosure-v1",
      commitRefLength: 10,
    }, tagline);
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
  const shortFooter = officialCodexDisclosureWithoutCallToAction();
  const malformedFooters = [
    "> " + footer.replace(/\n/g, "\n> "),
    ["```html", footer, "```"].join("\n"),
    footer.replace("<details> ", '<details class="extra"> '),
    footer.replace("</details>", ""),
    footer.replace("</details>", "<details>\n</details>\n</details>"),
    footer.replace("<summary>ℹ️ About Codex in GitHub</summary>", "<summary>ℹ️ About Codex in GitHub</summary>\n<summary>About Codex in GitHub</summary>"),
    footer.replace("</details>", "</details>\nPlease fix this."),
    footer.replace("Try commenting", "Please fix this. Try commenting"),
    shortFooter.replace(
      "If Codex has suggestions, it will comment; otherwise it will react with 👍.\n",
      "",
    ),
    shortFooter.replace("</details>", "Unexpected trailing note.\n</details>"),
    shortFooter.replace("</details>", "</details>\nUnexpected trailing note."),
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

  const shortFooter = parse([lead, "", officialCodexDisclosureWithoutCallToAction()].join("\n"));
  assert.equal(shortFooter.kind, "malformed");
  assert.equal(
    shortFooter.recoveryProvenance,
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
  assert.equal(
    codexInlineParentReviewBodyHasClosedGrammar({
      ...review,
      body: officialInlineParentReviewBody(
        undefined,
        officialCodexDisclosureWithoutCallToAction(),
      ),
    }),
    true,
    "the inline-parent wrapper accepts the closed disclosure without the trailing call-to-action line",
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
