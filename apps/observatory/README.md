> Canonical location: `harbourviewcompany-create/Brain/apps/observatory`. Consolidated from `harbourviewcompany-create/brain-control-plane` at `03e3c462ff8f8233033457fc703c418d21200b32`.

# Brain/apps/observatory

Brain Control Plane — operator UI and server-side BFF for the Brain cognitive runtime (Next.js).

Vercel project: `brain` (`prj_Fr14GlGBNeae7coqrnhgXteHC0jA`) — the canonical Vercel project for this repository.

Canonical production URL: `https://brain-seven-puce.vercel.app`.
Additional production aliases are `https://brain-harbourview.vercel.app` and `https://brain-git-main-harbourview.vercel.app`.

Vercel production deploys `harbourviewcompany-create/Brain` from `main` with Root Directory `apps/observatory`. The obsolete repository-root static placeholder is not part of production.

> The former `thebrain-sandy.vercel.app` belonged to a separate, pre-consolidation project and is not production authority.

## Production wiring authority

The canonical Brain ↔ control-plane production ownership, authentication, environment, deployment and verification record is [`docs/observatory/PRODUCTION_WIRING.md`](../../docs/observatory/PRODUCTION_WIRING.md).

## Security model

**Operators sign in before anything reaches the Brain.** `src/middleware.ts` requires a
valid signed operator session on every route except `/login` and the auth endpoints,
including `/api/brain/*` and `/api/brain-status`. The BFF attaches the server-side Brain
credential to everything it forwards, so an unauthenticated caller here would be an
unauthenticated caller against the Brain itself. Set `OBSERVATORY_ACCESS_KEY` and
`OBSERVATORY_SESSION_SECRET`; without both, the Observatory refuses every request rather
than falling open. Sessions are HttpOnly, SameSite=Lax and last 12 hours.

The browser talks only to same-origin `/api/brain/*` and receives no upstream credential.

Two upstream authentication paths exist, and which one applies depends on the Brain image
being addressed:

- **`Dockerfile.railway`** (`railway.brain-api-live.toml`, the BFF's default upstream)
  wraps the app in `VercelOidcAuthBridge`. It verifies the deployment token's issuer,
  audience and subject via `tools/vercel_oidc.py`, then exchanges it for the locally
  stored Brain API key. This is the OIDC path.
- **`Dockerfile`** (`railway.toml`, the repository default) runs `apps.api.tenant_app` and
  authenticates on `BRAIN_API_KEY` alone. It has no OIDC bridge and ignores the bearer
  token.

The BFF sends both credentials, and `apps/api/main.py` accepts any presented credential
that matches — so a deployment token no longer masks a valid `X-Brain-Api-Key`. Set
`BRAIN_UPSTREAM_ACCEPTS_OIDC=false` to stop forwarding the deployment token.

`BRAIN_API_KEY` is server-only and must equal the Brain runtime's `BRAIN_API_KEY`.
`BRAIN_API_URL` is also server-side and points to the Railway runtime.

Default upstream if `BRAIN_API_URL` is unset: `https://brain-api-live-production.up.railway.app`.

## Local

```bash
cp .env.example .env.local
npm install
npm run dev
```

## Vercel

1. Keep the Vercel project linked to `harbourviewcompany-create/Brain` on `main` with Root Directory `apps/observatory`.
2. Set `BRAIN_API_URL` to the production Railway runtime.
3. Configure `BRAIN_API_KEY` only when the server-only fallback path is intentionally required.
4. Redeploy.
5. Confirm the TopBar reports the API live and the browser continues to use `/api/brain`.

## Passwordless trusted-browser access

An authorized administrator can run `node scripts/create-device-link.mjs` with the existing high-entropy production operator access credential loaded in a private terminal. This does not require exporting the separate session signing secret. The operator-provisioning path requires a URL-safe credential of at least 43 characters; provision only cryptographically random credentials. Open the resulting private link on the intended iPhone, then tap **Open Brain**. The five-minute bearer link is replayable until expiry, is scoped to the canonical production origin, and is removed from browser history by the login UI. Do not publish or log the link. The browser receives a 30-day HttpOnly signed session; the legacy access key remains a recovery path and CI compatibility mechanism. Sign out clears the browser cookie; rotating the session signing secret invalidates all existing sessions. This is trusted-browser enrollment, not hardware-bound passkey authentication. No provider or database changes are needed. Existing authorization guards remain in effect.

## Evidence-driven cognitive executive

The existing authenticated daily cron now executes a bounded empirical investigation instead of repeating the historical planning queue. The recovered checkpoint and earlier journals remain immutable. The executive selects the least recently attempted supported investigation: deployment/source alignment or installed Next.js versus the public npm registry latest tag. Observations come from local deployment/package metadata and fixed public HTTPS authorities; raw bounded payloads, observation timestamps, competing hypotheses, abstentions and evidence-linked knowledge revisions are recorded. An unavailable source never changes knowledge. A separate content-addressed event chain is published through an ETag-conditional head; the immediate predecessor is replayed on reads. The operator can initiate a supported investigation once per UTC hour through the authenticated Observatory. These are temporal, domain-specific comparisons, not arbitrary fact verification, general reasoning, or calibrated probabilities. Full-history replay and an independent rollback anchor remain required. No additional service, schedule, or paid provider is introduced.

Executive ancestry audit: authenticated GET /api/brain/executive?audit=1 optionally accepts anchor_sequence and anchor_digest retained independently by the operator. The response identifies the observed head, verified traversal count and explicit partial status (bounded to 16 events per HTTP invocation). A valid head older than a retained anchor, or a divergent digest at the same sequence, is rejected with HTTP 409. This does not independently supply an anchor, and is not full-history certification for chains beyond the traversal budget. No automatic acceptance of a newly observed head as independent trust.

### Command-to-executive routing
Authenticated command intake now recognizes explicit “investigate deployment alignment” and “investigate dependency currency” in Inspect or Solve mode. The durable operator journal acts as the queue. A scheduled or operator-triggered next cycle reads a contiguous bounded scan, selects the first supported command, and records the scanned command references and cursor in the same conditional executive event. Unsupported text is retained in command history, not executed externally. Missing archive, cursor gap, or traversal-budget exhaustion fails closed. An abstention is a recorded investigation attempt, not completion or automatic retry. The existing daily/hourly budget remains. Executive replay checks embedded command references and routing deterministically; independent cross-ledger ancestry verification and general-purpose task handling remain outstanding.

## Renewable trusted-browser grants (candidate)

New device links issue versioned signed trusted-browser grants with a 30-day inactivity window, renewal in the last seven days on first-party top-level document navigation, and an immutable 365-day enrollment limit. Recovery-key sessions and existing untyped v1 cookies remain nonrenewable; enroll again to migrate. The grant is invalidated by rotation of either operator credential or session secret. Sign-out removes the local cookie but is not server-side revocation of copied bearer credentials. This design does not yet implement passkeys, per-device revocation, or renewal while a single page stays open without navigation. No persistent provider changes or cognitive data writes are required. Physical Safari and exact-head CI acceptance remain required.

## Cognitive execution continuity (candidate)

Authenticated executive diagnostics distinguish missing configuration, unverified checkpoint, command journal and executive ledger. The read-only diagnostic reports checkpoint cycles separately from verified executive attempts and command count. Supported operator commands request the existing guarded next-cycle endpoint after durable receipt, preserving the hourly budget and queue order. An uncertain execution does not cause a new command submission. Historical contradiction pairs are projected only from explicit left/right IDs present in the original belief set. Missing evidence, source identities and status remain unresolved; no historical data is rewritten. Physical device and live ledger acceptance remain required.

## Unified cognitive memory authority — read model (SLICE-251)

Authenticated GET `/api/brain/executive?memory=1` reconstructs a read-only graph from the independently selected historical checkpoint and up to eight committed executive events. Optional `q` performs bounded exact-substring retrieval. Historical and executive IDs are namespaced, root containment is not a semantic relationship, and missing references remain explicit. The verified suffix is not full ancestry and does not detect valid-head rollback without an independent anchor. No root, journal, graph, evidence or belief is written by the projection. Full historical event paging, command journal correlation, cross-domain semantic integration and working-memory writes remain separate engineering gates. Existing execution, authentication and test budgets remain unchanged.

## Memory-guided executive (SLICE-252)

Production scheduled and operator execution now require the verified unified memory read model at the same observed predecessor used for conditional publication. A bounded context receipt binds the graph digest, root, predecessor, relevant historical references and missing links. Autonomous selection gives missing knowledge and unresolved context bounded priority without starving older objectives. Fresh observations are still required: historical records are not votes. The executive records new, changed, unchanged or insufficient-evidence outcomes. Unchanged evidence corroborates without incrementing knowledge revisions; changed evidence supersedes the prior revision. Existing v1 events replay unchanged. Context receipts are digest-bound; independent reconstruction of all past context receipts and rollback anchoring remain separate acceptance gates. Only the existing two empirical objectives are supported. No provider, schedule, quota or historical storage changes.

Authenticated GET `/api/brain/executive?memory_context_audit=1` reconstructs the latest committed memory context from its original predecessor and compares the exact digest. A missing receipt, bounded ancestry or absent independent rollback anchor is never represented as full historical certification.

## Persistent cognitive workspace and bounded logical reasoning (SLICE-253)

New executive events opt in to workspace protocol 1. Attention has nine slots with deterministic recency/type prioritization; eviction removes attention only and is recorded in the same immutable event. Tasks retain their evidence-complete or needs-evidence status. The workspace and proof receipt are reconstructed from the existing CAS head; prior events retain their original replay format. Evidence comparison uses a bounded propositional entailment kernel with explicit unknown and inconsistent outcomes. Authenticated same-origin POST `/api/brain/executive?reason=1` accepts structured `premises`, `query`, and optional `includeLatestFacts`. It returns conditional entailment and counterexamples; operator assumptions are never written as knowledge. No external acquisition is performed by this endpoint. This is finite logical reasoning, not unrestricted natural-language, causal or counterfactual reasoning. Existing schedule and source domains remain unchanged. No new storage or provider changes. Rollback after new events requires a reader that supports workspace protocol 1; do not roll back to an incompatible reader.

Investigation planner protocol 1: authenticated same-origin POST `/api/brain/executive?plan=1` accepts a goal, ordered dependency checks and a propositional query. Existing cycles advance one ready check using fresh observations; three failed attempts per check block it. Results and composite proof are committed in the executive ledger. Only the two existing empirical adapters are supported; goal text is descriptive, not automatically decomposed. No new infrastructure.

Objective compiler: goal-only plan submission accepts conjunctions of explicitly supported natural-language clauses and rejects unknown clauses. New domains compare repository default branch to the declared main-branch policy and running Node major to newest active LTS major in the official Node release schedule. The latter does not assert vulnerability, support expiry, or upgrade necessity. Fixed read-only sources, bounded payloads, and versioned context preserve legacy replay. No unrestricted natural-language interpretation or arbitrary URL fetch.
