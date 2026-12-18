"""Offline signed cognitive checkpoints. No runtime keys or network access.

An external custodian must retain the trusted public key and latest checkpoint
digest independently of the snapshot. A valid signature alone cannot prevent
rollback to an older, correctly signed checkpoint.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import hmac
import json
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

if __package__:
    from tools.railway_turso_migration import open_immutable_sqlite, qident
else:
    from railway_turso_migration import open_immutable_sqlite, qident


FORMAT = "brain-cognitive-checkpoint-v1"
GRAPH_CERTIFICATE = "brain-graph-checkpoint-certificate-v1"
# Exclude only physical ledger layout and expiring telemetry from the logical
# comparison. All tables and schema, including these, remain signed.
LAYOUT = frozenset({"brain_events", "brain_event_segments", "brain_telemetry"})
REQUIRED = frozenset({
    "brain_events", "brain_event_segments", "brain_event_ids", "brain_event_type_counts",
    "beliefs", "evidence", "belief_evidence", "graph_nodes", "graph_edges",
    "rewire_events", "predictions", "attribution_records", "sources",
    "projection_checkpoints", "brain_sensory_inbox", "brain_signal_idempotency",
    "brain_cognition_owner", "brain_cognitive_cycle_journal",
    "brain_learning_receipts", "brain_learning_adaptation",
    "brain_graph_operations", "brain_graph_edge_identity",
})


def encode(value) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode("utf-8")


def digest(value) -> str:
    return hashlib.sha256(encode(value)).hexdigest()


def require_digest(value: str) -> str:
    if not isinstance(value, str) or len(value) != 64 or any(c not in "0123456789abcdef" for c in value):
        raise ValueError("expected lowercase SHA-256 digest")
    return value


def timestamp(value: str) -> str:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("canonical event timestamp lacks timezone")
    return parsed.astimezone(timezone.utc).isoformat()


def strict_json(value):
    def pairs(items):
        result = {}
        for key, item in items:
            if key in result:
                raise ValueError("duplicate JSON key")
            result[key] = item
        return result

    def invalid(token):
        raise ValueError(f"nonfinite JSON value: {token}")

    return json.loads(value, object_pairs_hook=pairs, parse_constant=invalid)


def event_record(row: dict) -> dict:
    payload = strict_json(row["payload"]) if isinstance(row["payload"], str) else row["payload"]
    if not isinstance(payload, dict):
        raise ValueError("event payload must be an object")
    return {
        "id": str(UUID(row["id"])), "event_type": row["event_type"],
        "aggregate_type": row["aggregate_type"], "aggregate_id": str(UUID(row["aggregate_id"])),
        "causation_id": str(UUID(row["causation_id"])) if row["causation_id"] is not None else None,
        "correlation_id": str(UUID(row["correlation_id"])) if row["correlation_id"] is not None else None,
        "payload": payload, "occurred_at": timestamp(row["occurred_at"]),
    }


def independent_events(connection) -> list[dict]:
    """Decode and verify hot and archived events without the runtime event store."""
    cursor = connection.execute(
        "SELECT id,event_type,aggregate_type,aggregate_id,causation_id,correlation_id,payload,occurred_at "
        "FROM brain_events"
    )
    columns = [item[0] for item in cursor.description]
    events = [event_record(dict(zip(columns, row, strict=True))) for row in cursor]
    for raw, checksum, count, compression, first_time, first_id, last_time, last_id, types in connection.execute(
        "SELECT payload,sha256,event_count,compression,first_occurred_at,first_event_id,"
        "last_occurred_at,last_event_id,event_types FROM brain_event_segments"
    ):
        if compression != "gzip+ndjson-v1" or hashlib.sha256(raw).hexdigest() != checksum:
            raise ValueError("archive checksum or compression mismatch")
        segment = [event_record(strict_json(line)) for line in gzip.decompress(raw).splitlines()]
        if not segment or len(segment) != count:
            raise ValueError("archive event count mismatch")
        ordered = sorted(segment, key=lambda e: (e["occurred_at"], e["id"]))
        if (segment != ordered or (ordered[0]["occurred_at"], ordered[0]["id"]) != (timestamp(first_time), first_id)
                or (ordered[-1]["occurred_at"], ordered[-1]["id"]) != (timestamp(last_time), last_id)
                or sorted({e["event_type"] for e in segment}) != sorted(strict_json(types))):
            raise ValueError("archive boundary or type metadata mismatch")
        events.extend(segment)
    ids = {event["id"]: event["occurred_at"] for event in events}
    permanent = {key: timestamp(value) for key, value in connection.execute("SELECT id,occurred_at FROM brain_event_ids")}
    counts = Counter(event["event_type"] for event in events)
    stored_counts = dict(connection.execute("SELECT event_type,event_count FROM brain_event_type_counts"))
    if len(ids) != len(events) or ids != permanent or dict(counts) != stored_counts:
        raise ValueError("canonical identity, timestamp or counter mismatch")
    events.sort(key=lambda e: (e["occurred_at"], e["id"]))
    return events


def independent_replay(connection) -> dict:
    events = independent_events(connection)
    return {"event_count": len(events), "sha256": digest(events)}


def typed(value):
    if value is None:
        return ["null"]
    if isinstance(value, bytes):
        return ["blob", len(value), hashlib.sha256(value).hexdigest()]
    if isinstance(value, float):
        return ["real", value.hex()]
    if isinstance(value, int):
        return ["integer", str(value)]
    if isinstance(value, str):
        return ["text", value]
    raise TypeError("unsupported SQLite storage type")


def _snapshot_manifest(connection, snapshot: Path) -> dict:
    schema = connection.execute(
        "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"
    ).fetchall()
    names = {row[1] for row in schema if row[0] == "table"}
    missing = sorted(REQUIRED - names)
    if missing:
        raise ValueError("missing required cognitive tables: " + ", ".join(missing))
    tables = {}
    for name in sorted(names):
        cursor = connection.execute("SELECT * FROM " + qident(name))
        columns = [column[0] for column in cursor.description]
        hashes = sorted(digest([typed(value) for value in row]) for row in cursor)
        tables[name] = {"columns": columns, "row_count": len(hashes), "sha256": digest(hashes)}
    replay = independent_replay(connection)
    with snapshot.open("rb") as handle:
        physical = hashlib.file_digest(handle, "sha256").hexdigest()
    return {"format": FORMAT, "snapshot_sha256": physical, "schema_sha256": digest(schema),
            "tables": tables, "canonical_replay": replay,
            "logical_state_sha256": digest({"replay": replay, "tables": {
                name: value for name, value in tables.items() if name not in LAYOUT
            }})}


def snapshot_manifest(snapshot: Path) -> dict:
    with open_immutable_sqlite(snapshot) as connection:
        return _snapshot_manifest(connection, snapshot)

def _validate_sequence(sequence: int, previous: str | None) -> None:
    if type(sequence) is not int or sequence < 1 or (sequence == 1) != (previous is None):
        raise ValueError("invalid checkpoint sequence or predecessor")
    if previous is not None:
        require_digest(previous)


def _signed_manifest(manifest: dict, private_key: Ed25519PrivateKey) -> dict:
    return {"manifest": manifest, "checkpoint_sha256": digest(manifest),
            "signature": private_key.sign(encode(manifest)).hex()}


def sign_checkpoint(snapshot: Path, private_key: Ed25519PrivateKey, *, sequence: int,
                    previous: str | None = None) -> dict:
    """Forensic attestation only. May preserve incomplete or divergent graph state."""
    _validate_sequence(sequence, previous)
    return _signed_manifest({"sequence": sequence, "previous_checkpoint_sha256": previous,
                             "snapshot": snapshot_manifest(snapshot)}, private_key)


def _certified_content(snapshot: Path) -> tuple[dict, dict]:
    # Local import avoids a module-level cycle: the independent graph
    # verifier shares only our standalone canonical archive decoder.
    if __package__:
        from tools.verify_graph_reconstruction import reconstruct
    else:
        from verify_graph_reconstruction import reconstruct

    # Both examinations share the same immutable snapshot session. The
    # context verifies exact source bytes again before returning.
    with open_immutable_sqlite(snapshot) as connection:
        graph = reconstruct(connection)
        if graph["status"] != "consistent" or graph["errors"] or graph["historical_gaps"]:
            raise ValueError("graph certification blocked: " + graph["status"])
        manifest = _snapshot_manifest(connection, snapshot)
    return manifest, graph


def certify_checkpoint(snapshot: Path, private_key: Ed25519PrivateKey, *, sequence: int,
                       previous: str | None = None) -> dict:
    """Sign a structural graph certificate only after independent reconstruction."""
    _validate_sequence(sequence, previous)
    manifest, graph = _certified_content(snapshot)
    return _signed_manifest({
        "certificate_type": GRAPH_CERTIFICATE,
        "sequence": sequence, "previous_checkpoint_sha256": previous,
        "snapshot": manifest, "graph_reconstruction": graph,
        "scope": "supported_graph_structural_consistency_only",
    }, private_key)


def _authenticate(envelope: dict, trusted_key: Ed25519PublicKey, expected_checkpoint_sha256: str) -> dict:
    expected = require_digest(expected_checkpoint_sha256)
    manifest = envelope["manifest"]
    actual = digest(manifest)
    if not hmac.compare_digest(actual, expected) or envelope["checkpoint_sha256"] != actual:
        raise ValueError("external checkpoint anchor mismatch or rollback")
    trusted_key.verify(bytes.fromhex(envelope["signature"]), encode(manifest))
    _validate_sequence(manifest["sequence"], manifest["previous_checkpoint_sha256"])
    return manifest


def verify_checkpoint(snapshot: Path, envelope: dict, trusted_key: Ed25519PublicKey,
                      *, expected_checkpoint_sha256: str) -> dict:
    """Verify forensic attestation; never downgrade a structural certificate."""
    manifest = _authenticate(envelope, trusted_key, expected_checkpoint_sha256)
    if set(manifest) != {"sequence", "previous_checkpoint_sha256", "snapshot"}:
        raise ValueError("not a forensic checkpoint; use verify-certified for certificates")
    if snapshot_manifest(snapshot) != manifest["snapshot"]:
        raise ValueError("signed snapshot content mismatch")
    return manifest


def verify_certified_checkpoint(snapshot: Path, envelope: dict, trusted_key: Ed25519PublicKey,
                                *, expected_checkpoint_sha256: str) -> dict:
    """Authenticate and independently re-execute the mandatory graph gate."""
    manifest = _authenticate(envelope, trusted_key, expected_checkpoint_sha256)
    if (set(manifest) != {"certificate_type", "sequence", "previous_checkpoint_sha256",
                          "snapshot", "graph_reconstruction", "scope"}
            or manifest["certificate_type"] != GRAPH_CERTIFICATE
            or manifest["scope"] != "supported_graph_structural_consistency_only"):
        raise ValueError("graph checkpoint certificate required")
    actual, graph = _certified_content(snapshot)
    if actual != manifest["snapshot"]:
        raise ValueError("signed snapshot content mismatch")
    if graph != manifest["graph_reconstruction"]:
        raise ValueError("signed graph reconstruction mismatch")
    return manifest


def compare_snapshots(first: Path, second: Path) -> dict:
    left, right = snapshot_manifest(first), snapshot_manifest(second)
    names = set(left["tables"]) | set(right["tables"])
    differences = sorted(name for name in names - LAYOUT
                         if left["tables"].get(name) != right["tables"].get(name))
    replay_equal = left["canonical_replay"] == right["canonical_replay"]
    return {"logical_state_equal": not differences and replay_equal,
            "different_tables": differences, "canonical_replay_equal": replay_equal,
            "physical_snapshot_equal": left["snapshot_sha256"] == right["snapshot_sha256"],
            "schema_equal": left["schema_sha256"] == right["schema_sha256"],
            "excluded_from_logical_comparison": sorted(LAYOUT),
            "behavioral_equivalence_certified": False}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    inspect = sub.add_parser("inspect")
    inspect.add_argument("snapshot", type=Path)
    for command, description in (
        ("sign", "Forensic attestation only"),
        ("certify", "Require independent graph consistency before signing"),
    ):
        sign = sub.add_parser(command, help=description)
        sign.add_argument("snapshot", type=Path)
        sign.add_argument("--private-key", type=Path, required=True, help="custodian-owned raw Ed25519 key")
        sign.add_argument("--sequence", type=int, required=True)
        sign.add_argument("--previous")
    for command, description in (
        ("verify", "Verify forensic attestation only"),
        ("verify-certified", "Require signed certificate and recompute graph consistency"),
    ):
        verify = sub.add_parser(command, help=description)
        verify.add_argument("snapshot", type=Path)
        verify.add_argument("--envelope", type=Path, required=True)
        verify.add_argument("--trusted-public-key", type=Path, required=True)
        verify.add_argument("--expected-checkpoint-sha256", required=True)
    compare = sub.add_parser("compare")
    compare.add_argument("first", type=Path)
    compare.add_argument("second", type=Path)
    args = parser.parse_args()
    if args.command == "inspect":
        result = snapshot_manifest(args.snapshot)
    elif args.command in ("sign", "certify"):
        signer = certify_checkpoint if args.command == "certify" else sign_checkpoint
        result = signer(args.snapshot, Ed25519PrivateKey.from_private_bytes(args.private_key.read_bytes()),
                        sequence=args.sequence, previous=args.previous)
    elif args.command in ("verify", "verify-certified"):
        verifier = verify_certified_checkpoint if args.command == "verify-certified" else verify_checkpoint
        result = verifier(args.snapshot, strict_json(args.envelope.read_text()),
                          Ed25519PublicKey.from_public_bytes(args.trusted_public_key.read_bytes()),
                          expected_checkpoint_sha256=args.expected_checkpoint_sha256)
    else:
        result = compare_snapshots(args.first, args.second)
    print(json.dumps(result, sort_keys=True, indent=2))
    if args.command == "compare" and not result["logical_state_equal"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
