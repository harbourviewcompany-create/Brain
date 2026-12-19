# Brain 22 — Cutover / Freeze Checklist

Status: **candidate documentation only**. Completing this list is required before any production merge, deployment, credential provisioning, schedule change, or anchored-mode activation.

PR: #249 (`audit/brain22-master-forensic-20261217`)

## Non-negotiable posture

- Default executive mode remains **legacy** until every gate below is checked.
- Anchored mode must stay fail-closed on legacy planner / reasoning / memory write paths.
- No silent bootstrap of independent checkpoint repositories.
- Rollback = reject/revert the candidate; never downgrade an active save in place.

## Pre-merge (isolated candidate)

- [x] Exact-head CI green (integrity, session, observatory, atlas, browser, control, postgres)
- [x] Activation HTTP contract: unauthenticated 401; authenticated activation read-only; POST/diagnostics refused when not production-enabled
- [x] v1 journal replay remains byte-equivalent under integrity fixtures
- [x] Evidence and prediction reviews remain separate tasks
- [x] Authority compromise flags reappraisal without deleting history
- [ ] Human review of lifecycle, authority-history, independent-checkpoint-service, executive route
- [ ] Optional automated review (CodeRabbit / Sourcery / Copilot) on non-draft PR

## Live authority & storage (before anchored activation)

- [ ] Independent checkpoint store provisioned in a **separate trust boundary** (credentials never shared with cognitive writer)
- [ ] Governance, source, reviewer, and witness keys issued; independence groups documented
- [ ] Read-only Blob / provider receipt of historical root verified against expected digest
- [ ] CAS race and lost-ack recovery exercised against the real repository
- [ ] Artifact integrity failures suppress active belief assessments (already fixture-tested)

## Cutover freeze

- [ ] Explicit operator decision to freeze v1 write surface or dual-run with receipts
- [ ] One-writer ownership confirmed across Vercel projects / Python / TS paths
- [ ] Durable execution receipts independent of short provider log retention
- [ ] Schedule remains unchanged until measured zero-cost limits and missed-run detection exist

## Device & ops certification

- [ ] Physical iPhone / authentic-data browser thresholds (CI browser is not a substitute)
- [ ] Backup restoration rehearsal of historical root
- [ ] Production HOLD lifted only by explicit owner authorization after the above

## Explicit non-goals of #249 alone

- Bulk merge of Python recovery lineages (#215–232)
- Merging superseded #204 without a current-topology correction
- Domain-general learning or automatic belief promotion
- Credential, billing, or infrastructure mutation

## Sign-off

| Gate | Owner | Date | Result |
|------|-------|------|--------|
| Isolated CI | | | |
| Human review | | | |
| Live authority | | | |
| Cutover freeze | | | |
| Device / ops | | | |
| Production HOLD lift | | | |
