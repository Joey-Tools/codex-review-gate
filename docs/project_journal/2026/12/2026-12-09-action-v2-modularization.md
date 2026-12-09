---
id: 20261209-action-v2-modularization
title: Modularize Action Templates, Security Lane, Reporting, and Client Helpers
status: active
created: 2026-12-09
updated: 2026-12-09
branch: wip/refactor-action-v2-modules
pr:
supersedes: []
superseded_by:
---

# Modularize Action Templates, Security Lane, Reporting, and Client Helpers

## Decisions and Reasons

- Extract cohesive modules under `packages/action/src/` while keeping
  `packages/action/src/v2/gate-runtime.mjs` as the sole `src/v2/` runtime entry
  point and preserving the exact v2.2 release-contract runtime module closure
  and public exports:
  - `packages/action/src/codex-templates.mjs`: declarative closed-grammar
    template engine shared by Codex Code Review and Codex Security Review
    (body projection, `<details>` disclosure validation, inline-parent review
    and clean Security Review comment templates).
  - `packages/action/src/v2-common.mjs`: shared v2 constants and pure utility
    helpers to maintain an acyclic module DAG.
  - `packages/action/src/v2-security-lane.mjs`: optional Security Review lane
    commit-ref helpers, reduction/supersession logic, dual-lane aggregation,
    and Security Review unblock action formatting.
  - `packages/action/src/v2-github-client.mjs`: v2 GitHub REST/GraphQL client,
    bounded response reader, pagination Link validator, snapshot budget, and
    typed runtime failure classes.
  - `packages/action/src/v2-reporting.mjs`: v2 report construction, GitHub
    Outputs/Summary/Sticky comment rendering, CLI redaction, verifier
    annotations, and unblock guidance.
  - `packages/action/src/v2-native-completion.mjs`: `codex-review-state:v1`
    summary selection, PR-body thumbs-up corroboration, and GraphQL editor
    authentication.
- Legacy `packages/action/src/gate.mjs` and `.github/workflows/state-machine.yml`
  are retained untouched because the repository ruleset requires the
  `Review gate state machine` check.
- No behavioral or public ABI changes are intended.

## Validation

- Local Node.js 24.15.0: `npm run check`, core/v2/provenance/security/shard
  test suites, and `git diff --check`.
- Release publication remains a separate version-only release-intent PR after
  implementation CI and Codex review pass.
