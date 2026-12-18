# Cognitive Atlas 20.0 — engineering register

Status: GO for isolated implementation, HOLD for production release and live source selection. Owner instruction: Brain Observatory 20.0 Master Cognitive Atlas directive. Baseline: 45c227557b7ea2093d3b5b358893ec51f6239b4c; production previously identified as 0a76c0a. Existing original-problem recovery register remains authoritative for historical-source investigation.

## Discovery and architecture boundaries

Inspected the existing app layout, route frame, middleware, operator-session contract, upstream proxy, sovereign kernel entry, API client, runtime schema types, legacy polling hook, structural verifier and original-problem recovery register. Exhaustive repository and provider audit is not yet complete. The existing proxy can enter the sovereign runtime; the legacy middleware permits unconfigured auth. Neither is appropriate as the new read-only trust boundary. Previous native browser experiments show styled root crashes while removal of animations or filters allowed rendering. The precise native mechanism and iPhone exception remain unproven.

Historical source: existing recovery register reports the inspected original Supabase project contains bootstrap records, not accumulated memory; original Blob/Railway history remains unreconciled. No source selected, provider configuration altered or historical record written by this work. Upstream endpoint semantics require a separate read-only audit before enabling Atlas access.

## Concept evaluation — design judgments, not measured user studies

Scores 1–5, higher better; equal weight, preliminary engineering judgment. Columns: information density / usability / transparency / accessibility / performance / originality / mobile.

| Concept | Structure | Scores | Total |
|---|---|---|---:|
| Cognitive cartography | Spatial relationship map, selectable nodes | 5/3/4/3/2/5/2 | 24 |
| Chronicle | Event-first temporal investigation | 4/4/5/5/5/3/5 | 31 |
| Knowledge library | Searchable evidence and belief catalog | 4/5/4/5/5/3/5 | 31 |
| Laboratory notebook | Hypotheses, experiments, measurements | 3/4/5/5/5/4/4 | 30 |
| Atlas folio | Sectional navigation, evidence records, chronology, source inspection | 4/5/5/5/5/4/5 | 33 |

Select Atlas folio: documentary editorial visual language, compact semantic navigation, source-specific record inspection, readable typography and no decorative render loop. Later add bounded relationship exploration as progressive enhancement; never substitute decorative maps for real relationships. Scores are not empirical certification.

## WP20-01 foundation

New /atlas route and independent components/style; shares existing Next.js host, root layout, login and session cryptography, but not old visual components, scene builders or polling hook. RouteFrame only bypasses legacy detail wrapper for /atlas. Separate GET-only /api/atlas/[source] explicitly verifies signed operator session even when legacy gate is disabled. No fallback to sovereign runtime. Upstream requires exact existing HTTPS origin/URL match, explicit ATLAS_READ_ONLY_UPSTREAM, upstream mode, approved hostname and API key. Railway denied under current zero-cost policy. No settings changed. This is a configuration and endpoint allowlist gate, not proof of upstream read-only semantics or historical provenance.

Versioned observations include endpoint, receipt timestamp, bounded scalar record fields, response count and partial-view flag. Limits: 512 KiB upstream payload, 100 returned records, 4,000 characters per field, 8-second server deadline, 10-second client deadline, 15-second selected-source polling cadence. No background polling or local storage. Receipt freshness is explicitly not upstream event freshness. Observations are not a historical ledger. Empty, unavailable and retained-on-error are distinct. Mission surface is read-only; no command submission.

## Work package register

| WP | Deliverable | State |
|---|---|---|
| 20-01 | Independent presentation foundation and guarded observation contract | Implemented candidate; CI and browser evidence pending |
| 20-02 | Complete repository/endpoint audit, original historical source reconciliation and read-only runtime certification | HOLD on authoritative source |
| 20-03 | Versioned event cursor, missed-event reconciliation, upstream time and independently verified liveness | Not implemented |
| 20-04 | Memory history, provenance and bounded relationship navigation | Not implemented beyond searchable received records |
| 20-05 | Empirical experiment, calibration and evaluation read models | Not implemented beyond predictions/outcomes |
| 20-06 | Idempotent command receipts, progress, cancellation and authorization | Not implemented; no command writes |
| 20-07 | Repeated styled Chromium/WebKit, physical iPhone, rotation, reconnect, resource measurements and rollback | Pending |
| 20-08 | Production replacement | HOLD pending certification and separate authorization |

Acceptance: exact-head contract, lint/type/build and existing suites; independent Atlas browser suite; reject unconfigured and expired operator access; malformed or absent data is explicit; no data writes, secrets in browser, or production calls during isolated tests. Physical iPhone Safari and historical continuity remain mandatory. No legacy test changes may be counted as a pass for Atlas. Rollback: reject branch; no production changes have occurred.


## WP20-02A — runtime authority and archived observation adapter

Audited source at 882fe172: apps/observatory/src/lib/sovereign-http.ts, sovereign-persist.ts, historical-memory.ts; apps/api/main.py, cockpit_read_routes.py, tools/live_cockpit_routes.py. Canonical cockpit GET endpoints are not interchangeable with the sovereign runtime: isolated sovereign health/runner reads can advance cognition; legacy persistence initialization can execute DDL; historical restore hydrates the cognitive kernel; compatibility approvals return an empty list with no authoritative approval query. No Atlas read may invoke those paths merely to get display data.

| Surface | Evidence in source | Atlas disposition |
|---|---|---|
| Health / runner | API reports runtime/projection state; legacy sovereign isolated GET may tick | Upstream only after explicit read certification; archived counters are not live |
| Signals / events / outcomes | Cockpit uses bounded ledger event reads | Eligible for later reviewed upstream access; archive reads only stored collections |
| Beliefs / evidence / predictions | API uses store/projection, refresh semantics require store-level audit | Explicitly certified upstream only; archive preserves stored fields |
| Curiosity | Canonical cockpit derives records from belief unknowns | Requires explicit endpoint semantics review; archive returns stored curiosity |
| Sources | Derived identifiers and timestamps may be synthesized | Blocked |
| Approvals | Empty compatibility placeholder | Blocked |

New source selector requires explicit authority mode, no fallback, exact allowed HTTPS upstream, source-specific certification configuration and a distinct observation credential. Configuration is not independent proof of backend read-only enforcement. The private archive adapter uses the existing fixed pathname sovereign/snapshot-live.json and authenticated SDK get, limits input to 8 MiB, validates the canonical SHA-256 using the existing historical-memory verifier, and requires independently anchored Brain identity. It never calls the legacy hydrate, seed, tick, persistence initialization or write paths. The Blob provider token itself has read/write capability; this code is GET-only but provider-level least privilege remains a release gate. No token or anchor was set, no Blob was retrieved, and no production configuration was modified. Stored learning-event and signal arrays may be bounded historical windows, not the complete ledger. Missing archived health, sources and approvals are explicitly blocked. Browser output distinguishes snapshot from live upstream and labels the digest and absence of liveness proof. No archived data is represented as current execution.

Regression coverage: exact mode/source, URL mismatch, missing/duplicate credential, missing source certification, archive digest and identity mismatch, unsupported collections, origin validation. The independent browser fixture includes explicit provenance; fixtures are not runtime evidence. WP20-02A is an implemented candidate, not certified source ownership. WP20-02B remains HOLD until authentic archive bytes and independent digest/identity evidence are recovered or an independently verified read-only runtime identity is established. Provider access, complete repository/store audit, event cursor and historical equivalence remain open. No production changes or source substitutions.


## WP20-03A — observation integrity and temporal navigation

Evidence confirmed on exact earlier commits:
- 45c2275 legacy recovery: Chromium and WebKit fully styled isolated runtime, graph interaction, 21-source degradation/recovery, inaccessible storage; run 49705141209 succeeded with zero reported failures.
- 882fe17 Atlas foundation: all nine recorded workflow runs succeeded; independent Atlas Chromium and WebKit run 49705895926 passed rendering, search, malformed response handling, expired session and viewport checks. These are isolated browser results, not physical iPhone or production certification.
- fec32b2 authority adapter: exact-head certification still in progress at inspection. Preserve this run, do not infer pass from previous commits.

Implemented shared server/browser semantic field checks, explicit timezone-bearing timestamp contract, required belief and event fields, counter/probability type and range checks, record-window size consistency and object identity validation. An observed-window comparison reports newly visible records, changed projections, unchanged projections and records no longer visible. It does not infer creation, deletion or causal continuity from bounded lists. Different source, archive digest, origin, or reversed receipt order suppresses comparison. For upstream windows, runtime instance identity is not yet certified: even compatible comparisons are only display-window differences. Events sort deterministically by reported occurrence time and ID tie-break without mutating records or claiming causal order. Added adversarial contract regressions and browser tests for displayed comparison, preserving previous fault/session tests. Late aborted reads are not published as successful observations. No production data, settings, credentials or infrastructure touched.

### Completeness and differentiating requirements (no unsupported market-superiority claims)

| Requirement | Missing or partial evidence | Required next engineering |
|---|---|---|
| Source ownership | Authentic historical bytes and independent digest/identity anchor missing | Recover original snapshot or ledger; independently reconcile identity, source history and scope |
| Read-only enforcement | Environment configuration and distinct API key do not prove upstream role; Blob credential is read/write | Verify provider-level least privilege and backend read-only transaction/endpoint enforcement |
| Temporal integrity | Bounded window diffs only, no durable cursor or identity epoch | Stable ledger sequence, explicit gaps/retention boundaries, replay verification, restart/restore detection |
| Runtime liveness | Receipt timestamp and counters are not independently verified execution | Persisted cycle/worker identifiers, producer timestamp, durable heartbeat, reconciliation after disconnection |
| Evidence graph | No verified relationship explorer or complete revision history | Typed edges with source citations and temporal validity; bounded traversal and evidence drill-down |
| Intelligence evaluation | Prediction/outcome read views only | Benchmark datasets, calibration, uncertainty, comparative baselines, reproducible experiment provenance |
| Operator missions | Read-only approval surface; compatibility endpoint blocked | Authorized durable idempotent command lifecycle, receipts, cancellation and audited recovery |
| Fault containment | Independent route but still shares host/root layout/auth | Route error boundaries, resource budgets, session revocation, malformed/oversize inputs and network tests |
| Device and endurance | Earlier head passed isolated browser suite; physical phone absent | Exact-head repeated Chromium/WebKit, orientation, backgrounding, network interruptions, resource measurements, physical iPhone |
| Release and rollback | No verified production authority or replacement deployment | Exact-head evidence, source/security signoff, staged release and tested rollback, separate authorization |
| Competitive differentiation | Design judgment only | Benchmark on published repeatable metrics against defined comparison systems; do not claim universal superiority |

Issue #52 concerns original design/document archive assets, not an independently authenticated cognitive runtime snapshot. Keep that preservation gap separate from memory recovery. No new archive bytes were retrieved. Full repository/provider discovery remains incomplete.

Next: certify WP20-02A and WP20-03A exact heads, recover independently anchored authentic source, then implement sequence-aware execution receipts and gap reconciliation. Neither observation comparison nor UI rendering proves Brain is actively thinking.


## WP20-03B — Cognitive Flight Recorder, session evidence

Exact-head inspection: authority adapter fec32b2 and semantic observation integrity 79d3fac each have nine successful workflow records, including independent Atlas Chromium/WebKit (49706391849 and 49706846877) and original Observatory resilience (49706391845 and 49706846959). Neither certifies physical iPhone, live source ownership or this newer branch.

Implemented bounded immutable session observation recorder, reported correlation exploration, deterministic event ordering, first/last receipt tracking, overlap and gap states, atomic rejection of conflicting retained event identities and backward receipts even across authority changes, and context reset for different archive digest or origin. Upstream identity remains unverified. Overlap is not continuity proof; absence is not deletion. Repeated IDs can only be compared while retained. Resource limits: at most 250 recorded events, 32 receipt entries, 1 MiB serialized event array including delimiters; not total JS heap or total session state. UI renders at most 20 recorder events per page. Eviction count counts discard occurrences, not unique lost events. Reported correlation within a retained segment is not causation or reconstructed hidden reasoning.

Lifecycle: selected-source polling only; one pending timer per effect; source navigation marks event observation interruption. Visibility/pagehide clears observations and invalidates outstanding reads using an epoch, pageshow/visibility resumes without publishing a late canceled response; 401/403 clears observations and stops polling. No persistent client storage or server writes. Session clearing is application-state behavior, not certified secure erasure of JS/browser caches.

Tests added: overlapping windows, duplicate IDs across receipts, conflicting event content, interruption, no-overlap gap, empty window, archive transition, backward receipt across context, immutable prior state, count/receipt/UTF-8 serialized retention. Browser tests preserve all prior checks and add event correlation, rejected conflict, failed-read recovery, navigation interruption, synthetic pagehide/pageshow with delayed response, and permission revocation. Exact new-head CI pending.

### Remaining critical gaps / next gates

- Original cognitive source and independent identity/hash anchor unavailable; no provider credential or historical record changed.
- True durable append order is not established by the existing (occurred_at, UUID) event cursor; late commits/backdated events can be missed. Do not mistake timestamp ordering or overlapping windows for complete replay. Need transactionally published monotonic sequence/epoch, bounded pagination, retention boundaries, reconciliation and restore divergence tests.
- Independently verified liveness and historical replay need authoritative persisted execution receipts, source identity, gap handling and causation references; not generated by polling.
- Flight recorder requires repeated exact-head Chromium/WebKit and real iPhone endurance/resource profiling; synthetic lifecycle events are not a real device backgrounding test.
- Complete graph provenance, memory revision exploration, experiment benchmark read models and secure idempotent mission lifecycle remain outstanding.
- Existing host/layout/auth sharing, provider-level read-only privileges and production rollback remain release gates. No production release authorized by this work package.

GO isolated engineering; HOLD production and source mutations. Reject draft branch to roll back. No cost or data changes.
