# Observatory 11.0 independent release candidate

Status: HOLD production. GO isolated CI only.

Base: 0a76c0acaec92e2063ec75e239c72f40d836be3a
Source: 35c1d919fed47d7a47e0c1d2c7a8f5d232b257dc (PR #215; all six returned workflows completed successfully).
Source Observatory tree: 744432564093847e987a68416f935a00620fe686.

## Extraction boundary

Copy the exact certified Observatory subtree, its isolated browser workflow, its frontend regression tests, and the zero-cost runtime validator adjustment required by the extracted authority resolver. Retain main's existing Python runtime, database schemas, deployment policy, dependency traceability and unrelated workflow definitions. No new dependencies, production environment modifications, or data changes. The pending WP-08 quantitative suite is deliberately excluded until its exact source evidence is available.

The master engineering register remains on PR #215. This document records release-specific provenance, not an alternate cognitive authority.

## Required certification

- Verify the resulting tree against the immutable base: only the Observatory subtree, isolated verification workflow, associated Python structural test, zero-cost validator and this record may differ.
- Execute independent exact-head CI, including browser fixture tests and governance checks. Source results are not certification of the extracted artifact.
- Confirm production runtime authority, allowed origin/host configuration, upstream identity, endpoint schema compatibility and historical persistence before any deployment.
- Existing production documentation includes legacy Railway references; the candidate explicitly rejects Railway and Fly upstreams. This mismatch is unresolved, not grounds for an implicit fallback.
- Run physical iPhone Safari, extended sessions, network fault tests and comparative quantitative measurements on the exact candidate.
- Verify deployment and rollback separately; no live write or scheduler activation permitted without authorization.

Rollback: discard/revert the isolated candidate; main and persistent cognitive state remain unchanged. No production promotion authorized.
