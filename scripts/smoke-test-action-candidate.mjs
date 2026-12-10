#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { verifyCandidate } from "./generate-action-release-provenance.mjs";

const OWNER = "owner";
const REPO = "repo";
const REPOSITORY = `${OWNER}/${REPO}`;
const REPO_ID = 424_242;
const PR_NUMBER = 17;
const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const OLD_HEAD_SHA = "c".repeat(40);
const TEST_MERGE_SHA = "e".repeat(40);

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new Error(`unexpected positional argument: ${token}`);
    }
    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`--${key} requires a value`);
    }
    options[key] = value;
    index += 1;
  }
  return options;
}

function listMjsFiles(directory, prefix = "") {
  const results = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`extracted candidate contains unexpected symlink: ${relativePath}`);
    }
    if (entry.isDirectory()) {
      results.push(...listMjsFiles(fullPath, relativePath));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      results.push(relativePath);
    }
  }
  return results.sort();
}

function parseOutputs(path) {
  return Object.fromEntries(
    readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const idx = line.indexOf("=");
        return [line.slice(0, idx), line.slice(idx + 1)];
      }),
  );
}

function buildMockPreloadSource() {
  return `
import { readFileSync } from "node:fs";

const scenario = JSON.parse(readFileSync(process.env.SMOKE_SCENARIO_PATH, "utf8"));
const OWNER = ${JSON.stringify(OWNER)};
const REPO = ${JSON.stringify(REPO)};
const REPOSITORY = ${JSON.stringify(REPOSITORY)};
const REPO_ID = ${REPO_ID};
const PR_NUMBER = ${PR_NUMBER};
const HEAD_SHA = ${JSON.stringify(HEAD_SHA)};
const BASE_SHA = ${JSON.stringify(BASE_SHA)};
const OLD_HEAD_SHA = ${JSON.stringify(OLD_HEAD_SHA)};
const TEST_MERGE_SHA = ${JSON.stringify(TEST_MERGE_SHA)};

const CODEX_BOT = {
  id: 90_510,
  node_id: "BOT_codex_smoke",
  login: "chatgpt-codex-connector[bot]",
  type: "Bot",
};
const ACTIONS_BOT = {
  id: 41_898_282,
  node_id: "BOT_actions_smoke",
  login: "github-actions[bot]",
  type: "Bot",
};
const HUMAN = {
  id: 90_511,
  node_id: "U_human_smoke",
  login: "joey",
  type: "User",
};
const CODEX_APP = { id: 1_234_567, slug: "chatgpt-codex-connector" };

const CODEX_FOOTER = [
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
  'Codex can also answer questions or update the PR. Try commenting "@codex address that feedback".',
  "</details>",
].join("\\n");

const SECURITY_FOOTER = [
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
].join("\\n");

const canonicalRequest = {
  id: 102,
  node_id: "IC_smoke_102",
  body: [
    "@codex review",
    "",
    "<!-- codex-review-gate-request-v2",
    JSON.stringify({
      baseRef: "main",
      baseRepositoryId: String(REPO_ID),
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      prNumber: String(PR_NUMBER),
      repositoryId: String(REPO_ID),
      runId: "7000",
      version: 2,
    }),
    "-->",
  ].join("\\n"),
  created_at: "2026-08-25T08:01:00Z",
  updated_at: "2026-08-25T08:01:00Z",
  html_url: \`https://github.com/\${REPOSITORY}/pull/\${PR_NUMBER}#issuecomment-102\`,
  user: ACTIONS_BOT,
  performed_via_github_app: { id: 15_368, slug: "github-actions" },
};

const codeCleanComment = {
  id: 202,
  node_id: "IC_smoke_202",
  body: [
    "<!-- codex-review-receipt:v1 -->",
    "",
    "Codex Review: Didn't find any major issues. Delightful!",
    "",
    \`**Reviewed commit:** \\\`\${HEAD_SHA.slice(0, 10)}\\\`\`,
    "",
    CODEX_FOOTER,
  ].join("\\n"),
  created_at: "2026-08-25T08:02:00Z",
  updated_at: "2026-08-25T08:02:00Z",
  html_url: \`https://github.com/\${REPOSITORY}/pull/\${PR_NUMBER}#issuecomment-202\`,
  user: CODEX_BOT,
  performed_via_github_app: CODEX_APP,
};

const securityCleanComment = {
  id: 203,
  node_id: "IC_smoke_203",
  body: [
    "<!-- codex-review-receipt:v1 -->",
    "",
    "### 🛡️ Codex Security Review · _Automatically triggered_",
    "",
    "Security review completed. No security issues were found in this pull request.",
    "",
    \`**Reviewed commit:** \\\`\${HEAD_SHA.slice(0, 10)}\\\`\`,
    "",
    "[View security finding report](https://chatgpt.com/codex/cloud/tasks/task_smoke_123)",
    "",
    "_Only the user who started this review can view the report in Codex._",
    "",
    SECURITY_FOOTER,
  ].join("\\n"),
  created_at: "2026-08-25T08:03:00Z",
  updated_at: "2026-08-25T08:03:00Z",
  html_url: \`https://github.com/\${REPOSITORY}/pull/\${PR_NUMBER}#issuecomment-203\`,
  user: CODEX_BOT,
  performed_via_github_app: CODEX_APP,
};

const codeFindingComment = {
  id: 204,
  node_id: "IC_smoke_204",
  body: [
    "### 💡 Codex Review",
    "",
    \`- [P1] Smoke finding at https://github.com/\${REPOSITORY}/blob/\${HEAD_SHA}/src/app.mjs#L10-L12\`,
  ].join("\\n"),
  created_at: "2026-08-25T08:02:00Z",
  updated_at: "2026-08-25T08:02:00Z",
  html_url: \`https://github.com/\${REPOSITORY}/pull/\${PR_NUMBER}#issuecomment-204\`,
  user: CODEX_BOT,
  performed_via_github_app: CODEX_APP,
};

const securityInlineParent = {
  id: 398,
  state: "COMMENTED",
  commit_id: OLD_HEAD_SHA,
  submitted_at: "2026-08-25T07:55:00Z",
  created_at: "2026-08-25T07:55:00Z",
  html_url: \`https://github.com/\${REPOSITORY}/pull/\${PR_NUMBER}#pullrequestreview-398\`,
  user: CODEX_BOT,
  body: [
    "<!-- codex-review-receipt:v1 -->",
    "",
    "",
    "### 🛡️ Codex Security Review · _Automatically triggered_",
    "",
    "Here are some automated security review suggestions for this pull request.",
    "",
    \`**Reviewed commit:** \\\`\${OLD_HEAD_SHA.slice(0, 10)}\\\`\`,
    "    ",
    "",
    SECURITY_FOOTER,
  ].join("\\n"),
};

const malformedSecurityReview = {
  ...securityInlineParent,
  id: 399,
  html_url: \`https://github.com/\${REPOSITORY}/pull/\${PR_NUMBER}#pullrequestreview-399\`,
  body: \`\${securityInlineParent.body}\\nUnexpected extra security payload.\`,
};

const issueComments = scenario.name === "pass-with-security"
  ? [canonicalRequest, codeCleanComment, securityCleanComment]
  : scenario.name === "security-blocker"
    ? [canonicalRequest, codeCleanComment]
    : [canonicalRequest, codeFindingComment];

const reviews = scenario.name === "pass-with-security"
  ? [securityInlineParent]
  : scenario.name === "security-blocker"
    ? [malformedSecurityReview]
    : [];

const repository = {
  id: REPO_ID,
  full_name: REPOSITORY,
  default_branch: "main",
  fork: false,
  owner: { login: OWNER },
  name: REPO,
};

const pullRequest = {
  number: PR_NUMBER,
  state: "open",
  draft: false,
  merged: false,
  merged_at: null,
  comments: issueComments.length,
  commits: 1,
  merge_commit_sha: TEST_MERGE_SHA,
  user: HUMAN,
  head: {
    sha: HEAD_SHA,
    ref: "feature/smoke",
    user: HUMAN,
    repo: { id: REPO_ID, full_name: REPOSITORY },
  },
  base: {
    sha: BASE_SHA,
    ref: "main",
    user: HUMAN,
    repo: { id: REPO_ID, full_name: REPOSITORY },
  },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = String(init.method || "GET").toUpperCase();
  const path = url.pathname;

  if (url.origin !== "https://api.github.com") {
    throw new Error(\`Unexpected external origin in smoke test: \${url.origin}\`);
  }
  if (method === "GET" && path === \`/repos/\${REPOSITORY}\`) {
    return json(repository);
  }
  if (method === "GET" && path === \`/repos/\${REPOSITORY}/pulls/\${PR_NUMBER}\`) {
    return json(pullRequest);
  }
  if (method === "GET" && path === \`/repos/\${REPOSITORY}/issues/\${PR_NUMBER}/comments\`) {
    const page = Number(url.searchParams.get("page") || "1");
    return json(page === 1 ? issueComments : []);
  }
  if (method === "GET" && path.startsWith(\`/repos/\${REPOSITORY}/issues/comments/\`)) {
    const id = Number(path.split("/").pop());
    const found = issueComments.find((comment) => comment.id === id);
    return found ? json(found) : json({ message: "Not Found" }, 404);
  }
  if (method === "GET" && path === \`/repos/\${REPOSITORY}/pulls/\${PR_NUMBER}/reviews\`) {
    const page = Number(url.searchParams.get("page") || "1");
    return json(page === 1 ? reviews : []);
  }
  if (method === "GET" && path.startsWith(\`/repos/\${REPOSITORY}/pulls/\${PR_NUMBER}/reviews/\`)) {
    const id = Number(path.split("/").pop());
    const found = reviews.find((review) => review.id === id);
    return found ? json(found) : json({ message: "Not Found" }, 404);
  }
  if (method === "GET" && path === \`/repos/\${REPOSITORY}/commits/\${HEAD_SHA.slice(0, 10)}\`) {
    return json({ sha: HEAD_SHA });
  }
  if (method === "GET" && path === \`/repos/\${REPOSITORY}/commits/\${TEST_MERGE_SHA}\`) {
    return json({ sha: TEST_MERGE_SHA, parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }] });
  }
  if (method === "GET" && path === \`/repos/\${REPOSITORY}/actions/runs/7001\`) {
    return json({
      id: 7001,
      workflow_id: 9001,
      run_number: 1,
      run_attempt: 1,
      event: "pull_request",
      status: "in_progress",
      conclusion: null,
      path: ".github/workflows/codex-review-gate.yml",
      head_sha: HEAD_SHA,
      head_branch: "feature/smoke",
      display_title: \`codex-review-gate-verifier/\${PR_NUMBER}/\${TEST_MERGE_SHA}\`,
      created_at: "2026-08-25T08:00:00Z",
      html_url: \`https://github.com/\${REPOSITORY}/actions/runs/7001\`,
      repository: { id: REPO_ID, full_name: REPOSITORY },
      head_repository: { id: REPO_ID, full_name: REPOSITORY },
      pull_requests: [{ number: PR_NUMBER, head: { sha: HEAD_SHA }, base: { sha: BASE_SHA } }],
    });
  }
  if (method === "POST" && path === "/graphql") {
    const payload = JSON.parse(String(init.body || "{}"));
    const query = String(payload.query || "");
    if (query.includes("CodexReviewGateDeletedComments")) {
      return json({
        data: {
          repository: {
            nameWithOwner: REPOSITORY,
            pullRequest: {
              number: PR_NUMBER,
              baseEpochTimelineItems: {
                filteredCount: 0,
                pageCount: 0,
                nodes: [],
              },
              timelineItems: {
                totalCount: 0,
                filteredCount: 0,
                pageCount: 0,
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
              comments: {
                totalCount: issueComments.length,
                nodes: issueComments.map((comment) => ({
                  databaseId: String(comment.id),
                  body: comment.body,
                  createdAt: comment.created_at,
                  updatedAt: comment.updated_at,
                  lastEditedAt: null,
                })),
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      });
    }
    if (query.includes("CodexReviewGateRequestReactions")) {
      const variables = payload.variables || {};
      const responseData = {};
      for (const [key, nodeId] of Object.entries(variables)) {
        const match = /^nodeId(\\d+)$/u.exec(key);
        if (!match) continue;
        const alias = \`comment\${match[1]}\`;
        const matched = issueComments.find((comment) => comment.node_id === nodeId);
        responseData[alias] = {
          __typename: "IssueComment",
          id: nodeId,
          databaseId: matched ? String(matched.id) : "0",
          pullRequest: {
            number: PR_NUMBER,
            repository: { databaseId: REPO_ID, nameWithOwner: REPOSITORY },
          },
          reactions: {
            totalCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }
      return json({ data: responseData });
    }
    const message = \`Unexpected GraphQL query in smoke test: \${query.slice(0, 120)}\`;
    process.stderr.write(\`[smoke-mock-error] \${message}\\n\`);
    throw new Error(message);
  }
  const message = \`Unexpected GitHub API call in smoke test: \${method} \${path}\`;
  process.stderr.write(\`[smoke-mock-error] \${message}\\n\`);
  throw new Error(message);
};
`;
}

export function extractAndSmokeTestCandidate({
  candidateDir,
  extractActionDir = null,
}) {
  const resolvedCandidate = resolve(candidateDir);
  verifyCandidate(resolvedCandidate);
  const candidate = JSON.parse(readFileSync(join(resolvedCandidate, "candidate.json"), "utf8"));
  const archiveName = candidate.archive.name;
  const archivePath = join(resolvedCandidate, archiveName);
  if (!existsSync(archivePath) || !lstatSync(archivePath).isFile()) {
    throw new Error(`candidate archive missing: ${archiveName}`);
  }

  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "codex-review-gate-candidate-smoke-")));
  const extractedDir = extractActionDir
    ? (mkdirSync(resolve(extractActionDir), { recursive: true, mode: 0o700 }), realpathSync(resolve(extractActionDir)))
    : join(workDir, "action");
  try {
    mkdirSync(extractedDir, { recursive: true, mode: 0o700 });
    execFileSync("tar", ["-xzf", archivePath, "--strip-components=1", "-C", extractedDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const actionYaml = readFileSync(join(extractedDir, "action.yml"), "utf8");
    assert.match(actionYaml, /^  using:\s*node24$/mu, "packaged action.yml must declare using: node24");
    assert.match(
      actionYaml,
      /^  main:\s*src\/v2\/gate-runtime\.mjs$/mu,
      "packaged action.yml must declare main: src/v2/gate-runtime.mjs",
    );

    const mjsFiles = listMjsFiles(extractedDir);
    assert.ok(
      mjsFiles.includes("src/v2/gate-runtime.mjs"),
      "packaged archive must include src/v2/gate-runtime.mjs",
    );
    for (const relPath of mjsFiles) {
      execFileSync(process.execPath, ["--check", join(extractedDir, relPath)], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    }

    const preloadPath = join(workDir, "smoke-fetch-preload.mjs");
    writeFileSync(preloadPath, buildMockPreloadSource(), { mode: 0o600 });
    const eventPath = join(workDir, "pull-request-event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        action: "synchronize",
        number: PR_NUMBER,
        repository: { full_name: REPOSITORY },
        pull_request: {
          number: PR_NUMBER,
          merge_commit_sha: TEST_MERGE_SHA,
          head: { sha: HEAD_SHA, ref: "feature/smoke", repo: { full_name: REPOSITORY } },
          base: { sha: BASE_SHA, ref: "main", repo: { full_name: REPOSITORY } },
        },
      }),
      { mode: 0o600 },
    );

    const runtimeEntry = join(extractedDir, "src/v2/gate-runtime.mjs");
    const scenarios = [
      {
        name: "pass-with-security",
        expectedExitCode: 0,
        expectedHealth: "healthy",
        expectedOutcome: "success",
        expectedRecovery: "none",
        expectedSummaryPattern: /Gate outcome: \*\*success\*\*/u,
      },
      {
        name: "security-blocker",
        expectedExitCode: 1,
        expectedHealth: "healthy",
        expectedOutcome: "pending",
        expectedRecovery: "request_clean_generation",
        expectedSummaryPattern: /Codex Security Review is blocking on PR \\#17/u,
      },
      {
        name: "code-finding-failure",
        expectedExitCode: 1,
        expectedHealth: "healthy",
        expectedOutcome: "failure",
        expectedRecovery: "fix_findings",
        expectedSummaryPattern: /Gate outcome: \*\*failure\*\*/u,
      },
    ];

    for (const scenario of scenarios) {
      const scenarioDir = join(workDir, scenario.name);
      mkdirSync(scenarioDir, { recursive: true, mode: 0o700 });
      const scenarioPath = join(scenarioDir, "scenario.json");
      const outputPath = join(scenarioDir, "github-output.txt");
      const summaryPath = join(scenarioDir, "github-summary.md");
      writeFileSync(scenarioPath, JSON.stringify({ name: scenario.name }), { mode: 0o600 });
      writeFileSync(outputPath, "", { mode: 0o600 });
      writeFileSync(summaryPath, "", { mode: 0o600 });

      const env = {
        PATH: process.env.PATH || "",
        HOME: workDir,
        TMPDIR: workDir,
        SMOKE_SCENARIO_PATH: scenarioPath,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REF: `refs/pull/${PR_NUMBER}/merge`,
        GITHUB_SHA: TEST_MERGE_SHA,
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_API_URL: "https://api.github.com",
        GITHUB_RUN_ID: "7001",
        GITHUB_OUTPUT: outputPath,
        GITHUB_STEP_SUMMARY: summaryPath,
        RUNNER_OS: "Linux",
        RUNNER_ENVIRONMENT: "github-hosted",
        INPUT_GITHUB_TOKEN: "smoke-test-token",
        INPUT_PR_NUMBER: String(PR_NUMBER),
        INPUT_EXPECTED_HEAD_SHA: HEAD_SHA,
        INPUT_OPERATION: "reconcile",
        INPUT_REQUEST_REVIEW: "false",
        INPUT_LIMITS_PROFILE: "default",
      };

      // Run strictly from an unrelated cwd so no relative import can escape the archive.
      const child = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(preloadPath).href, runtimeEntry],
        {
          cwd: scenarioDir,
          env,
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      if (child.error) {
        throw new Error(
          `${scenario.name}: ${child.error.message}\nstderr:\n${child.stderr || "<empty>"}`,
        );
      }
      assert.equal(
        child.status,
        scenario.expectedExitCode,
        `${scenario.name}: unexpected exit code ${child.status}\nstderr:\n${child.stderr}`,
      );
      const outputs = parseOutputs(outputPath);
      assert.equal(outputs.execution_health, scenario.expectedHealth, `${scenario.name}: execution_health`);
      assert.equal(outputs.gate_outcome, scenario.expectedOutcome, `${scenario.name}: gate_outcome`);
      assert.equal(outputs.recovery_code, scenario.expectedRecovery, `${scenario.name}: recovery_code`);
      assert.equal(outputs.retry_safe, "false", `${scenario.name}: retry_safe`);
      const summary = readFileSync(summaryPath, "utf8");
      assert.match(summary, scenario.expectedSummaryPattern, `${scenario.name}: summary`);
    }

    return {
      archiveName,
      extractedDir,
      mjsFileCount: mjsFiles.length,
      scenariosPassed: scenarios.map((item) => item.name),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const options = parseArguments(process.argv.slice(2));
  if (!options.candidate) {
    throw new Error("--candidate is required");
  }
  const result = extractAndSmokeTestCandidate({
    candidateDir: options.candidate,
    extractActionDir: options["extract-action-dir"] || null,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
