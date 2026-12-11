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

## WP-10 — independently verified source test transfer and live configuration inventory (2026-12-10)
Source 045d459ae56cc317467859da437e00e31335ea67 passed all six returned workflows. Observatory run 48676297856 job 149615107368 logs confirm foundation Chromium/Firefox/iPhone WebKit 3/3 and advanced browser cases 6/6. Artifact 16469323014 contains quantitative evidence; raw timings not yet inspected. Copy only exact verified foundation smoke source by blob identity; no application or runtime change. The earlier statement excluding WP-08 applies to the initial candidate, not this commit. Candidate-specific CI required anew.

Read-only authenticated Vercel inventory: project brain (prj_Fr14GlGBNeae7coqrnhgXteHC0jA), framework fastapi, live flag false, SSO protection enabled; latest returned production deployment dpl_JCqauGsE84U3xmU6ecnLDK6jpxZJ READY, source 0a76c0acaec92e2063ec75e239c72f40d836be3a. This is hosting metadata, not an authenticated runtime probe. Project environment key inventory (decrypt=false, values not inspected): BRAIN_API_URL, BRAIN_API_KEY, legacy DATABASE_URL/BRAIN_WORKER_DATABASE_URL and BLOB_READ_WRITE_TOKEN present; BRAIN_RUNTIME_MODE, BRAIN_API_ALLOWED_HOSTS, OBSERVATORY_ALLOWED_ORIGINS, OBSERVATORY_ACCESS_KEY, OBSERVATORY_SESSION_SECRET, BRAIN_STORAGE_BACKEND, TURSO_DATABASE_URL and TURSO_AUTH_TOKEN absent. Railway connector returned zero accessible projects; this is not proof that legacy services or historical data no longer exist.

Canonical repository API entrypoint api/index.py refuses startup without turso/libsql selection; brain/adapters/turso.py requires database URL and remote token. Root vercel.json specifies Next.js and a legacy cron; do not assume framework metadata establishes route composition or current runtime. No live API probes performed because import/configuration may initialize schemas and legacy reads may mutate cognition. Do not change env or deploy merely to test an assumed data authority. Before cutover, establish identity and read-only access to authoritative historical stores, exact API route and persistence compatibility, safe deployment topology, configuration and authenticated physical-device certification; scheduler remains HOLD. No secret values, live credentials, data changes, new services or production release. Rollback: revert isolated test/documentation commit.

## WP-11 — canonical prediction and upstream authorization compatibility (2026-12-10)
SOURCE main apps/api/main.py::_serialize_prediction emits confidence, expected_value and status, but not forecast_probability. Existing essential decoder required forecast_probability and would reject a nonempty real canonical response. Fix: independently validate and label both fields; missing forecast probability remains Not reported, not inferred from confidence. Tests use the exact canonical shape and verify separate explicit probability, missing uncertainty and invalid confidence. SOURCE BFF passed Python upstream 401 directly, while foundation interpreted 401 as operator expiry; map upstream identity rejection to sanitized 502, keeping route-level operator 401 intact. Diagnostic readiness now requires both health and protected beliefs HTTP success, not public health alone. Existing upstream 403 semantics retained. Add executable transport classification assertions. No new storage, authentication credentials, backend changes, live probes or release. CI pending, source-level causal analysis only; no live reproduction claimed. Remaining: canonical runtime persistence ownership, end-to-end authenticated integration, production config, physical Safari, performance comparison and long sessions. GO isolated CI; HOLD production. Rollback: revert this isolated commit.
