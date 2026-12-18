"""Read-only catalog inventory of an explicitly identified Brain PostgreSQL source.

Run before exports, with a restricted source credential. Reports relation
metadata and estimated rows, never cognitive payloads. Does not enable cron,
create objects, load a runtime or select a storage authority.
"""
from __future__ import annotations

import json
import os
import sys

from tools.audit_sovereign_snapshots import AuditError

# Catalog relations only. No user-defined relation, function or view is queried.
INVENTORY_QUERY = """
SELECT n.nspname, c.relname, c.relkind, c.reltuples::bigint,
       c.relrowsecurity, c.relforcerowsecurity
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','p','m','v','f')
  AND n.nspname NOT IN ('pg_catalog','information_schema')
  AND n.nspname NOT LIKE 'pg_toast%'
  AND n.nspname NOT LIKE 'pg_temp_%'
ORDER BY n.nspname, c.relname
LIMIT 10001
"""
EXTENSIONS_QUERY = "SELECT extname FROM pg_catalog.pg_extension ORDER BY extname LIMIT 1001"
EXPECTED = frozenset(("brain_events", "brain_event_ids", "beliefs", "evidence",
                      "predictions", "sovereign_snapshot", "sovereign_event",
                      "brain_sensory_inbox", "brain_signal_idempotency"))


def inspect(conn) -> dict:
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            cur.execute("SET LOCAL statement_timeout = '10s'")
            cur.execute("SET LOCAL lock_timeout = '3s'")
            cur.execute("SET LOCAL search_path = pg_catalog")
            cur.execute("SHOW transaction_read_only")
            if cur.fetchone() != ("on",):
                raise AuditError("readonly_transaction_required")
            cur.execute(INVENTORY_QUERY)
            relations = cur.fetchall()
            cur.execute(EXTENSIONS_QUERY)
            extensions = cur.fetchall()
    if len(relations) > 10000 or len(extensions) > 1000:
        raise AuditError("catalog_inventory_limit")
    rows = [
        {"schema": schema, "name": name, "kind": kind,
         "estimated_rows": count if count >= 0 else None,
         "rls": rls, "force_rls": force}
        for schema, name, kind, count, rls, force in relations
    ]
    # Mere object presence is not evidence of valid contents or authority.
    expected = sorted({r["name"] for r in rows if r["schema"] == "public"
                       and r["kind"] in ("r", "p") and r["name"] in EXPECTED})
    ext = [r[0] for r in extensions]
    return {"release_verdict": "HOLD", "catalog_only": True,
            "counts_are_estimates": True, "relations": rows,
            "expected_public_tables_present": expected,
            "extensions": ext, "scheduler_review_required": "pg_cron" in ext,
            "source_authority_verified": False}


def main() -> int:
    dsn = os.environ.get("BRAIN_HISTORICAL_POSTGRES_READONLY_DSN", "")
    if not dsn:
        print("historical_readonly_dsn_required", file=sys.stderr)
        return 2
    try:
        import psycopg
        with psycopg.connect(dsn, connect_timeout=5, autocommit=True) as conn:
            result = inspect(conn)
    except Exception:
        print("historical_catalog_inspection_failed", file=sys.stderr)
        return 2
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
