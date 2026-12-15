"""Inspect existing stores only; no schema initialization or write transactions."""
import hashlib
import json
import os
from pathlib import Path

OUT = Path("evidence")
OUT.mkdir(exist_ok=True)
report = {"source": "historical-ledger", "commit": os.environ.get("GITHUB_SHA")}
def hash_rows(rows):
    digest = hashlib.sha256()
    count = 0
    for row in rows:
        encoded = json.dumps(list(row), default=str, separators=(",", ":"), ensure_ascii=False).encode()
        digest.update(len(encoded).to_bytes(8, "big"))
        digest.update(encoded)
        count += 1
    return {"count": count, "sha256": digest.hexdigest()}

def postgres():
    dsn = os.environ.get("DATABASE_URL", "")
    if not dsn:
        return {"status": "not_configured"}
    try:
        import psycopg
        from psycopg.conninfo import conninfo_to_dict

        # Accept valid URI and libpq keyword DSNs, but never probe an unrelated
        # project or reveal the supplied value, hostname, username or password.
        if dsn.startswith("postgresql+psycopg://"):
            dsn = "postgresql://" + dsn.removeprefix("postgresql+psycopg://")
        try:
            config = conninfo_to_dict(dsn.strip())
        except Exception:
            return {"status": "invalid_remote_configuration"}
        ref = "fkvwjhevjjfoiyoaeuzf"
        host = config.get("host", "").lower()
        username = config.get("user", "").lower()
        direct = host == f"db.{ref}.supabase.co"
        pooler = host.endswith(".pooler.supabase.com") and username.endswith(f".{ref}")
        if not (direct or pooler) or any(key in config for key in ("service", "hostaddr", "passfile")):
            return {"status": "original_project_identity_not_confirmed"}
        with psycopg.connect(dsn, connect_timeout=8, sslmode="require", options="-c default_transaction_read_only=on -c statement_timeout=15000") as conn:
            with conn.cursor() as cur:
                cur.execute("SHOW transaction_read_only")
                if cur.fetchone()[0] != "on":
                    return {"status": "read_only_not_confirmed"}
                cur.execute("SELECT to_regclass('public.brain_events')::text, to_regclass('public.sovereign_snapshot')::text")
                ledger, snapshot = cur.fetchone()
                result = {"status": "reachable", "ledger_present": bool(ledger), "snapshot_present": bool(snapshot)}
                if ledger:
                    cur.execute("SELECT count(*), min(occurred_at), max(occurred_at) FROM public.brain_events")
                    count, first, last = cur.fetchone()
                    result["ledger"] = {"count": count, "first": str(first), "last": str(last)}
                    cur.execute("SELECT id, occurred_at, event_type FROM public.brain_events ORDER BY occurred_at, id")
                    result["ledger_index"] = hash_rows(cur)
                if snapshot:
                    cur.execute("SELECT ticks, updated_at, octet_length(payload::text), md5(payload::text) FROM public.sovereign_snapshot WHERE id='live'")
                    row = cur.fetchone()
                    result["snapshot"] = None if row is None else {"ticks": row[0], "updated_at": str(row[1]), "bytes": row[2], "postgres_text_md5": row[3]}
                return result
    except Exception:
        return {"status": "read_failed"}

def turso():
    url, token = os.environ.get("TURSO_DATABASE_URL", ""), os.environ.get("TURSO_AUTH_TOKEN", "")
    if not url or not token:
        return {"status": "not_configured"}
    if not url.startswith(("libsql://", "https://")):
        return {"status": "invalid_remote_configuration"}
    try:
        import libsql
        conn = libsql.connect(database=url, auth_token=token)
        try:
            # Do not construct TursoDatabase: its constructor initializes schema.
            tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            result = {"status": "reachable", "ledger_present": "brain_event_ids" in tables, "hot_events_present": "brain_events" in tables, "segments_present": "brain_event_segments" in tables}
            if "brain_event_ids" in tables:
                result["ledger_index"] = hash_rows(conn.execute("SELECT id, occurred_at FROM brain_event_ids ORDER BY occurred_at,id"))
            if "brain_events" in tables:
                result["hot_event_count"] = conn.execute("SELECT count(*) FROM brain_events").fetchone()[0]
            if "brain_event_segments" in tables:
                row = conn.execute("SELECT count(*),coalesce(sum(event_count),0) FROM brain_event_segments").fetchone()
                result["segments"], result["archived_event_count"] = row
            return result
        finally:
            conn.close()
    except Exception:
        return {"status": "read_failed"}

report["postgres"] = postgres()
report["turso"] = turso()
report["historical_identity_verified"] = False
(OUT / "historical-ledger-discovery.json").write_text(json.dumps(report, indent=2))
print(json.dumps(report, indent=2))
