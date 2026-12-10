---
id: 20261210-release-candidate-smoke-gate
title: Add Packaged Action Candidate Smoke Gate to Release and CI Pipelines
status: completed
created: 2026-12-10
updated: 2026-12-10
branch: wip/release-candidate-smoke-gate
pr: https://github.com/Joey-Tools/codex-review-gate/pull/165
supersedes: []
superseded_by:
---

# Add Packaged Action Candidate Smoke Gate to Release and CI Pipelines

## Decisions and Reasons

- Add `scripts/smoke-test-action-candidate.mjs` to validate the exact packaged
  release tarball in complete isolation from the source checkout:
  - Verifies `candidate.json` / archive integrity, extracts the `.tar.gz` into
    an isolated temporary directory, checks `action.yml` (`using: node24`,
    `main: src/v2/gate-runtime.mjs`), syntax-checks every packaged `.mjs` file,
    and executes three offline end-to-end scenarios against the extracted
    runtime (`pass-with-security`, `security-blocker`, `code-finding-failure`)
    asserting exit codes, `GITHUB_OUTPUT`, and `GITHUB_STEP_SUMMARY`.
  - Optionally materializes the extracted Action tree (`--extract-action-dir`)
    so the GitHub Actions workflow can invoke `uses: ./.smoke-action` directly
    on the live Actions Node 24 runner with zero network access and assert the
    exact `INPUT_*` parsing and `GITHUB_OUTPUT` contract.
- Gate `.github/workflows/sync-action-subtree.yml` by adding a credential-free
  `smoke-test-candidate` job (`needs: assemble`, `runs-on: ubuntu-24.04`,
  `timeout-minutes: 14`) and requiring `publication_plan` (`needs: [assemble, smoke-test-candidate]`)
  before `publish` / `marketplace-production` approval.
- Run the same packaged candidate smoke check and Node 24 `uses: ./.smoke-action`
  runner verification in `.github/workflows/ci.yml`'s `release-intent` job so
  version-only release PRs verify the packaged Action before merging.
- Keep this publisher-control change strictly separate from any
  `release-manifest.json` release-intent PR per `docs/RELEASING.md`.

## Validation

- Local Node.js 24.15.0: `npm run check`, `git diff --check`, isolated
  end-to-end execution of `extractAndSmokeTestCandidate` against a real built
  candidate archive, plus `ci-test-shard`, `workflow-security-contract`,
  `release-provenance`, `v2-action`, and `v2-release-pipeline` workflow
  contract tests.
