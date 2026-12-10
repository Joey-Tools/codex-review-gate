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
    Outputs/Summary/Sticky comment rendering, file persistence, CLI redaction,
    verifier annotations, and unblock guidance.
  - `packages/action/src/v2-native-completion.mjs`: `codex-review-state:v1`
    summary selection, PR-body thumbs-up corroboration, and GraphQL editor
    authentication.
  - `packages/action/src/v2-request-protocol.mjs`: canonical request
    construction/parsing, physical boundary classifiers, REST/GraphQL shape
    validators, fingerprints, comparators, sticky comment writes, and snapshot
    stability helpers.
  - `packages/action/src/v2-history-latch.mjs`: GraphQL comment edit/deletion
    history, observed-history latching, pending-review deletion confirmation,
    base epoch tracking, and exact carrier refetches.
  - `packages/action/src/v2-evidence-reducer.mjs`: pure Code Review evidence
    reduction, request generation lineage, duplicate-cohort closure, and
    current-head clean recovery.
  - `packages/action/src/v2-controller.mjs`: completion reporting, verifier run
    inventory/reruns, and `begin-review` automatic request orchestration.
- Retired legacy v1 runtime, schemas, tests, and workflow after the repository
  `PR must pass CI` ruleset switched from `Review gate state machine` to the
  unified `CI gate` check:
  - Removed `packages/action/src/gate.mjs`, `packages/action/src/evidence-budget.mjs`,
    `packages/action/producer-receipt.schema.json`, `packages/action/decision-table.json`,
    `.github/workflows/state-machine.yml`, `test/gate-runner.test.mjs`,
    `test/producer-receipt.test.mjs`, `test/evidence-budget.test.mjs`, and
    `test/support/fake-github-fetch.mjs`.
  - Pruned `packages/action/src/core.mjs` (2,520 → 1,020 lines) and
    `test/core.test.mjs` (5,017 → 2,336 lines) to retain only the v2 Codex
    artifact/grammar parsers and their tests.
- No v2 behavioral or public ABI changes are intended.

## Validation

- Local Node.js 24.15.0: `npm run check`, core/v2/provenance/security/shard
  test suites, and `git diff --check`.
- Release publication remains a separate version-only release-intent PR after
  implementation CI and Codex review pass.
