# Independent Observatory 11.0 release candidate — HOLD

Date: 2026-12-10. Base: 0a76c0acaec92e2063ec75e239c72f40d836be3a. Source: 9e954c29aca8b386785be075d26a47d9bdbd5ee7, PR #215. Source CI: 6/6 workflows, 1167 tests passed (one warning), 9/9 browser scenarios. Evidence: https://github.com/harbourviewcompany-create/Brain/actions/runs/48656199024 and https://github.com/harbourviewcompany-create/Brain/actions/runs/48656198968.

Scope: 38 Observatory application, test and isolated CI files transplanted. No Python cognition, schema, migrations, maintenance or worker changes. Legacy Sovereign read safety and cron HOLD are included, not a certified production scheduler transition. Do not merge or deploy until runtime/scheduler ownership is verified. The branch is outside Vercel deployment-enabled patterns; ignore-build skips non-main.

Production metadata: project brain, team harbourview, production deployment dpl_JCqauGsE84U3xmU6ecnLDK6jpxZJ READY, framework fastapi, rootDirectory null, live false. Canonical alias https://brain-seven-puce.vercel.app. Repository vercel.json declares nextjs. Returned production environment inventory contains BRAIN_API_URL, BLOB_READ_WRITE_TOKEN and DATABASE_URL, but did not list BRAIN_STORAGE_BACKEND, TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, BRAIN_RUNTIME_MODE, BRAIN_API_ALLOWED_HOSTS, OBSERVATORY_ACCESS_KEY, OBSERVATORY_SESSION_SECRET, OBSERVATORY_ALLOWED_ORIGINS or CRON_SECRET. No secret values read. This does not establish actual runtime or persistence ownership. api/index.py requires turso/libsql, disables inline cognition; prior main BFF can fall back to Sovereign and advance cognitive state during reads. Do not probe potentially mutating live reads.

## Release gates
- [ ] Exact candidate CI and diff scope verification.
- [ ] Establish authoritative writer, memory store, verified backup and continuity; reconcile Blob versus libSQL.
- [ ] Reconcile framework/routes, verified upstream identity and approved secure operator configuration.
- [ ] Resolve scheduler continuity without unintended second writer or disabling the sole writer.
- [ ] Independent backend authorization, rate limiting and session lifecycle verification.
- [ ] Production-equivalent isolated staging without production credentials, actual command reconciliation and performance evidence.
- [ ] Physical iPhone Safari verification.
- [ ] Validate exact staged artifact, obtain production authorization, establish reversible traffic rollback, verify post-release memory continuity.
- [ ] Record evidence and approved release decision.

No production deployment, secrets, scheduler, storage or memory changes authorized by this candidate. Never merge the broad experimental PR as an Observatory fix.

## Candidate certification correction
Initial exact candidate a284298 failed the zero-cost policy validator (runs 48676045511, 48676002038 and 48676002071): the legacy validator inspected inline BFF text, while the transplanted BFF delegates to runtime-authority.ts. Transplant the matching certified validator from 9e954c2. This verifies explicit mode and host allowlist, rejects Railway/Fly, forbids remote/production fixture and requires redirect rejection; no relaxation of policy or deployment safeguards. New exact-candidate CI required. No backend or production change.
