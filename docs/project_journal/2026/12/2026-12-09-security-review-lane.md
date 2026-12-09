---
id: 20261209-security-review-lane
title: Separate Codex Security Review Template and Lane Aggregation
status: completed
created: 2026-12-09
updated: 2026-12-09
branch: wip/security-review-inline-compat
pr: https://github.com/Joey-Tools/codex-review-gate/pull/158
supersedes: []
superseded_by:
---

# Separate Codex Security Review Template and Lane Aggregation

## Decisions and Reasons

- Parse official Codex Security Review issue comments and pull-request reviews
  with dedicated closed templates in `packages/action/src/core.mjs`, separate
  from the Codex Code Review templates, and evaluate them in an optional
  Security Review lane in `packages/action/src/v2/gate-runtime.mjs` before
  aggregating both lanes into the final gate verdict.
- Security Review is optional: absent Security Reviews never block, and valid
  Security Review artifacts (clean no-findings receipts and closed
  inline-parent review wrappers) never satisfy the required Code Review lane on
  their own. Inline security finding threads continue to be enforced separately
  by GitHub's required conversation-resolution rule.
- Keep Security Review artifacts out of Code Review `opaqueTopLevelProviderActivities`
  so trailing clean Security Review receipts no longer veto Code Review head
  clean recovery.
- Preserve fail-closed blocking for edited, malformed, non-clean, extra-payload,
  or invalid-provenance Security Review artifacts, and explicitly identify
  Codex Security Review blockers in both the gate reason and `Steps to unblock`
  guidance. Unedited malformed/non-clean Security Review artifacts can be
  superseded only by a strictly newer unedited clean Security Review receipt
  whose commit resolves unambiguously to the exact current head (and after any
  base retarget epoch); edited comments and invalid-provenance errors remain
  unrecoverable in place and explicitly direct a replacement PR.
- Legacy v1 (`packages/action/src/gate.mjs`) is intentionally left unchanged.

## Validation

- Local Node.js 24.15.0 `npm run check`, core/v2/contract/action test suites,
  and `git diff --check`. Both Node.js 20 and 24 CI matrices and
  `codex/github-review-gate` passed in
  [implementation PR #158](https://github.com/Joey-Tools/codex-review-gate/pull/158).
  The source squash commit `e2f17e6823bb745f0330a96d32f9472d737b9018`
  matches the tree of the exact reviewed head.
- Regressions cover Security Review clean and inline-parent closed grammars,
  historical Security Review inline-parent reviews plus trailing clean receipts
  replaying the observed PR #282 shape, optional absent Security Review,
  security-alone rejection, supersession by a newer exact-head clean Security
  Review receipt, unrecoverable edited/provenance persistence, and Security
  Review unblock guidance for single and dual-lane blockers.

## Release Intent

- The stable 2.2.18 intent packages that source, with the verified v2.2.17
  public parent `15a15958e78364d17041ed15a4fd876ad0be4eb4`. The manifest and
  package version are the only non-journal changes in the intent.
- The default-branch manifest push starts the existing publisher. Human
  `marketplace-production` approval and independent verification of the
  immutable release and signed floating `v2` remain separate from source
  delivery. Existing floating consumers need no workflow edit.

## Evidence

- Observed failing verifier run on `Joey-Tools/codex-private-workflows#282`:
  `https://github.com/Joey-Tools/codex-private-workflows/actions/runs/48291985499/job/148272831034`,
  where seven historical official Security Review inline-parent pull-request
  reviews were rejected as `unrecognized Codex terminal pull-request-review format`.
