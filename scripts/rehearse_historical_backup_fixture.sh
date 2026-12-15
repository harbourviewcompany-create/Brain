#!/usr/bin/env bash
# Synthetic recovery rehearsal ONLY. Never accepts a historical backup, DSN,
# external credential, or live database identifier.
set -euo pipefail
if [[ $# -ne 0 ]]; then exit 2; fi
umask 077
work="$(mktemp -d)"
source_id=""
target_id=""
cleanup() {
  if [[ -n "$source_id" ]]; then docker rm -f "$source_id" >/dev/null 2>&1 || true; fi
  if [[ -n "$target_id" ]]; then docker rm -f "$target_id" >/dev/null 2>&1 || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
image=postgres:17
docker pull "$image"
source_id="$(docker run -d --network none -e POSTGRES_PASSWORD=fixture-only "$image")"
target_id="$(docker run -d --network none -e POSTGRES_PASSWORD=fixture-only "$image")"
for id in "$source_id" "$target_id"; do
  for attempt in $(seq 1 60); do
    # TCP readiness avoids the temporary init server (Unix socket only).
    if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres -d postgres >/dev/null 2>&1; then break; fi
    if [[ "$attempt" == 60 ]]; then exit 1; fi
    sleep 1
  done
  docker exec "$id" createdb -U postgres brain_fixture
done
docker exec -i "$source_id" psql -X -v ON_ERROR_STOP=1 -U postgres -d brain_fixture <<'SQL'
CREATE TABLE public.sovereign_snapshot (
  id text PRIMARY KEY, version text NOT NULL, ticks integer NOT NULL,
  identity_digest text NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE public.sovereign_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tick integer NOT NULL, event_type text NOT NULL, payload jsonb NOT NULL
);
INSERT INTO public.sovereign_snapshot VALUES (
  'live', '1.3.0-sovereign-v5', 12, 'synthetic-fixture-only',
  '{"version":"1.3.0-sovereign-v5","ticks":12,"processed":12,
  "identityDigest":"synthetic-fixture-only","phase":"wake","focus":null,
  "goals":[],"goalLock":null,"lastDelta":"","lastCycle":null,
  "selfPhase":"observing","sleepPressure":0.1,"stress":0.2,"wm":[],
  "beliefs":[{"id":"fixture-belief","statement":"synthetic test only"}],
  "evidence":[],"predictions":[],"outcomes":[],"signals":[],"contradictions":[],
  "curiosity":[],"learning":[],"edges":[]}'::jsonb
);
INSERT INTO public.sovereign_event(tick,event_type,payload) VALUES
  (11,'fixture.observed','{"sequence":1}'),(12,'fixture.revised','{"sequence":2}');
SQL
docker exec "$source_id" pg_dump -U postgres -d brain_fixture --no-owner --no-privileges | gzip -c > "$work/original.sql.gz"
python -m tools.verify_historical_backup --source "$work/original.sql.gz" --preserve-as "$work/preserved.sql.gz" > "$work/intake.json"
cmp "$work/original.sql.gz" "$work/preserved.sql.gz"
# Only SQL generated above by our own disposable source is executed.
gzip -dc "$work/preserved.sql.gz" | docker exec -i "$target_id" psql -X -v ON_ERROR_STOP=1 -U postgres -d brain_fixture >/dev/null
for name in source target; do
  id="$source_id"
  if [[ "$name" == target ]]; then id="$target_id"; fi
  docker exec "$id" psql -X -At -v ON_ERROR_STOP=1 -U postgres -d brain_fixture -c "SELECT payload::text FROM public.sovereign_snapshot WHERE id='live'" > "$work/$name.json"
  docker exec "$id" psql -X -At -v ON_ERROR_STOP=1 -U postgres -d brain_fixture -c "SELECT to_jsonb(e)::text FROM public.sovereign_event e ORDER BY id" > "$work/$name.events"
  docker exec "$id" psql -X -At -v ON_ERROR_STOP=1 -U postgres -d brain_fixture -c "SELECT last_value,is_called FROM public.sovereign_event_id_seq" > "$work/$name.sequence"
  docker exec "$id" pg_dump -U postgres -d brain_fixture --schema-only --no-owner --no-privileges | sed '/^\\restrict /d; /^\\unrestrict /d' > "$work/$name.schema"
done
cmp "$work/source.events" "$work/target.events"
cmp "$work/source.sequence" "$work/target.sequence"
cmp "$work/source.schema" "$work/target.schema"
python -m tools.audit_sovereign_snapshots --postgres "$work/source.json" --blob "$work/target.json" > "$work/comparison.json"
python - "$work" <<'PY'
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
intake = json.loads((p / "intake.json").read_text())
comparison = json.loads((p / "comparison.json").read_text())
assert intake["gzip_integrity_verified"] is True
assert comparison["comparison"] == "identical_snapshot"
assert comparison["collections"]["beliefs"]["shared_ids"] == 1
assert len((p / "source.events").read_text().splitlines()) == 2
assert comparison["release_verdict"] == "HOLD"
print(json.dumps({"fixture_only": True, "archive_integrity": True,
                  "independent_cluster_restore": True, "snapshot_equivalence": True,
                  "event_equivalence": True, "sequence_equivalence": True,
                  "schema_equivalence": True, "historical_source_verified": False,
                  "release_verdict": "HOLD"}, sort_keys=True))
PY
