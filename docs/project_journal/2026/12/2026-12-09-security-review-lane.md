---
id: 20261209-security-review-lane
title: Separate Codex Security Review Template and Lane Aggregation
status: active
created: 2026-12-09
updated: 2026-12-09
branch: wip/security-review-inline-compat
pr:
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
  and `git diff --check`.
- Regressions cover Security Review clean and inline-parent closed grammars,
  historical Security Review inline-parent reviews plus trailing clean receipts
  replaying the observed PR #282 shape, optional absent Security Review,
  security-alone rejection, and Security Review unblock guidance for single and
  dual-lane blockers.

## Evidence

- Observed failing verifier run on `Joey-Tools/codex-private-workflows#282`:
  `https://github.com/Joey-Tools/codex-private-workflows/actions/runs/48291985499/job/148272831034`,
  where seven historical official Security Review inline-parent pull-request
  reviews were rejected as `unrecognized Codex terminal pull-request-review format`.
