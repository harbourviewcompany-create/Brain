"""Export the exact legacy PostgreSQL snapshot without starting Brain.

Use an independently identified historical database and a restricted read-only
credential. No provider lookup, schema creation, fallback, seeding or import.
The export is sensitive; keep it outside the repository and public artifacts.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys

from tools.audit_sovereign_snapshots import (
    MAX_BYTES, AuditError, _invalid_constant, _unique_object, validate_snapshot,
)

# Bound the payload on the server before transmitting it to the client.
# The metadata and content come from the same repeatable-read snapshot.
QUERY = f"""SELECT CASE WHEN octet_length(convert_to(payload::text, 'UTF8')) <= {MAX_BYTES}
                        THEN payload::text ELSE NULL END,
                  ticks, version, identity_digest,
                  octet_length(convert_to(payload::text, 'UTF8'))
FROM public.sovereign_snapshot WHERE id = 'live' LIMIT 2"""


def extract(conn) -> bytes:
    # Explicit read-only transaction even when a source credential is overly broad.
    # This does not certify the role as read-only; use restricted credentials.
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            cur.execute("SET LOCAL statement_timeout = '10s'")
            cur.execute("SET LOCAL lock_timeout = '3s'")
            cur.execute("SHOW transaction_read_only")
            if cur.fetchone() != ("on",):
                raise AuditError("readonly_transaction_required")
            cur.execute(QUERY)
            rows = cur.fetchall()
    if len(rows) != 1:
        raise AuditError("exact_live_snapshot_required")
    payload, ticks, version, identity, size = rows[0]
    if type(size) is not int or size < 0:
        raise AuditError("invalid_snapshot_size")
    if size > MAX_BYTES:
        raise AuditError("snapshot_size_limit")
    if not isinstance(payload, str):
        raise AuditError("invalid_snapshot_payload")
    raw = payload.encode("utf-8")
    if len(raw) != size:
        raise AuditError("snapshot_size_mismatch")
    snapshot = validate_snapshot(json.loads(payload, object_pairs_hook=_unique_object,
                                            parse_constant=_invalid_constant))
    if (snapshot["ticks"], snapshot["version"], snapshot["identityDigest"]) != (ticks, version, identity):
        raise AuditError("snapshot_envelope_mismatch")
    return raw


def preserve(raw: bytes, destination: Path) -> dict:
    # Exclusive creation with owner-only permissions; never overwrite an export.
    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        # Retain any partial file for forensic review, not automatic reuse.
        raise
    return {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
            "source": "postgres_legacy_snapshot", "release_verdict": "HOLD"}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    dsn = os.environ.get("BRAIN_HISTORICAL_POSTGRES_READONLY_DSN", "")
    if not dsn:
        print("historical_readonly_dsn_required", file=sys.stderr)
        return 2
    try:
        import psycopg
        with psycopg.connect(dsn, connect_timeout=5, autocommit=True) as conn:
            raw = extract(conn)
        report = preserve(raw, args.output)
    except Exception:
        # Driver errors can contain source addresses or credentials.
        print("historical_snapshot_export_failed; source not certified", file=sys.stderr)
        return 2
    print(json.dumps(report, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
