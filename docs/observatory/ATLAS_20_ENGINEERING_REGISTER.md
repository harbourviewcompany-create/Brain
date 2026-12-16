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
