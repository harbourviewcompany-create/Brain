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
