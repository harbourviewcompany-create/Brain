"""Offline, non-mutating reconciliation of legacy Sovereign snapshot exports.

Never contacts a runtime or provider, chooses a winner, or imports data.
Run in a trusted environment; do not publish the underlying snapshots.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path
from typing import Any

MAX_BYTES = 64 * 1024 * 1024
VERSION = "1.3.0-sovereign-v5"
COLLECTIONS = (
    "beliefs", "evidence", "predictions", "outcomes", "signals",
    "contradictions", "curiosity", "learning", "edges",
)
REQUIRED = frozenset((
    "version", "ticks", "processed", "identityDigest", "phase", "focus",
    "goals", "goalLock", "lastDelta", "lastCycle", "selfPhase",
    "sleepPressure", "stress", "wm", *COLLECTIONS,
))


class AuditError(ValueError):
    """Contains only fixed, non-sensitive error codes."""


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise AuditError("duplicate_json_key")
        result[key] = value
    return result


def _invalid_constant(_: str) -> Any:
    raise AuditError("non_finite_json_number")


def _digest(value: Any) -> str:
    try:
        encoded = json.dumps(
            value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False,
        ).encode("ascii")
    except (ValueError, TypeError, RecursionError):
        raise AuditError("noncanonical_json") from None
    return hashlib.sha256(encoded).hexdigest()


def _count(value: Any) -> bool:
    return type(value) is int and 0 <= value <= 2**53 - 1


def _valid_text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _finite_number(value: Any) -> bool:
    return type(value) in (float, int) and math.isfinite(value)


def validate_snapshot(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or not REQUIRED.issubset(value):
        raise AuditError("snapshot_fields_missing")
    if value["version"] != VERSION:
        raise AuditError("unsupported_snapshot_version")
    if not _count(value["ticks"]) or not _count(value["processed"]):
        raise AuditError("invalid_cycle_counts")
    if not _valid_text(value["identityDigest"]):
        raise AuditError("invalid_identity_digest")
    if value["phase"] not in ("wake", "attend", "revise", "predict", "dream", "rest"):
        raise AuditError("invalid_phase")
    if not _valid_text(value["selfPhase"]) or not isinstance(value["lastDelta"], str):
        raise AuditError("invalid_state_description")
    if value["focus"] is not None and not isinstance(value["focus"], str):
        raise AuditError("invalid_focus")
    for name in ("goals", "wm"):
        if not isinstance(value[name], list) or any(
            not isinstance(item, str) for item in value[name]
        ):
            raise AuditError("invalid_text_collection")
    lock = value["goalLock"]
    if lock is not None and (
        not isinstance(lock, dict) or not isinstance(lock.get("content"), str)
        or not _count(lock.get("untilTick"))
    ):
        raise AuditError("invalid_goal_lock")
    if value["lastCycle"] is not None and not isinstance(value["lastCycle"], dict):
        raise AuditError("invalid_last_cycle")
    for name in ("sleepPressure", "stress"):
        if not _finite_number(value[name]):
            raise AuditError("invalid_state_number")
    for name in COLLECTIONS:
        rows = value[name]
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise AuditError("invalid_record_collection")
    # These three arrays are hydrated into Maps keyed by id. Silent overwrite
    # or dropping a row would destroy evidence, so reject ambiguous identity.
    for name in ("beliefs", "evidence", "predictions"):
        ids = [row.get("id") for row in value[name]]
        if any(not _valid_text(identity) for identity in ids):
            raise AuditError("invalid_map_identity")
        if len(set(ids)) != len(ids):
            raise AuditError("duplicate_map_identity")
    _digest(value)  # Reject non-finite nested values, preserve unknown fields.
    return value


def load_snapshot(path: Path) -> dict[str, Any]:
    try:
        with path.open("rb") as stream:
            raw = stream.read(MAX_BYTES + 1)
    except OSError:
        raise AuditError("snapshot_unavailable") from None
    if len(raw) > MAX_BYTES:
        raise AuditError("snapshot_size_limit")
    try:
        decoded = json.loads(
            raw.decode("utf-8"), object_pairs_hook=_unique_object,
            parse_constant=_invalid_constant,
        )
        return validate_snapshot(decoded)
    except AuditError:
        raise
    except (UnicodeError, ValueError, RecursionError, OverflowError):
        raise AuditError("invalid_snapshot_json") from None


def _index(rows: list[dict[str, Any]]) -> tuple[dict[str, str], int, int]:
    indexed: dict[str, str] = {}
    duplicates = 0
    missing = 0
    for row in rows:
        identity = row.get("id")
        if not _valid_text(identity):
            missing += 1
            continue
        if identity in indexed:
            duplicates += 1
            continue
        indexed[identity] = _digest(row)
    return indexed, duplicates, missing


def reconcile(postgres: dict[str, Any], blob: dict[str, Any]) -> dict[str, Any]:
    postgres = validate_snapshot(postgres)
    blob = validate_snapshot(blob)
    pg_hash, blob_hash = _digest(postgres), _digest(blob)
    collection_report: dict[str, Any] = {}
    for name in COLLECTIONS:
        pg, pg_duplicates, pg_missing = _index(postgres[name])
        bl, bl_duplicates, bl_missing = _index(blob[name])
        shared = pg.keys() & bl.keys()
        collection_report[name] = {
            "postgres_count": len(postgres[name]),
            "blob_count": len(blob[name]),
            "postgres_only_ids": len(pg.keys() - bl.keys()),
            "blob_only_ids": len(bl.keys() - pg.keys()),
            "shared_ids": len(shared),
            "shared_id_content_conflicts": sum(pg[key] != bl[key] for key in shared),
            "postgres_duplicate_ids": pg_duplicates,
            "blob_duplicate_ids": bl_duplicates,
            "postgres_missing_ids": pg_missing,
            "blob_missing_ids": bl_missing,
            "exact_collection_match": _digest(postgres[name]) == _digest(blob[name]),
        }
    exact = pg_hash == blob_hash
    # A matching snapshot is not evidence of a current writer, complete event
    # history, backup, or compatibility with Turso's independent event model.
    return {
        "schema": "sovereign-offline-reconciliation-v1",
        "release_verdict": "HOLD",
        "comparison": "identical_snapshot" if exact else "divergent_snapshots",
        "postgres": {"ticks": postgres["ticks"], "processed": postgres["processed"],
                     "canonical_sha256": pg_hash},
        "blob": {"ticks": blob["ticks"], "processed": blob["processed"],
                 "canonical_sha256": blob_hash},
        "identity_digest_matches": postgres["identityDigest"] == blob["identityDigest"],
        "collections": collection_report,
        "automatic_source_selection": False,
        "limitations": [
            "Snapshot equality does not establish a current authoritative writer.",
            "The historical exporter truncates signal and learning histories to 40 records.",
            "Turso event replay and migration equivalence must be independently established.",
            "No snapshot content, object IDs, paths, or credentials are emitted.",
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--postgres", required=True, type=Path)
    parser.add_argument("--blob", required=True, type=Path)
    args = parser.parse_args()
    try:
        if args.postgres.samefile(args.blob):
            raise AuditError("same_export_file")
        report = reconcile(load_snapshot(args.postgres), load_snapshot(args.blob))
    except (AuditError, OSError, OverflowError) as error:
        code = str(error) if isinstance(error, AuditError) else "snapshot_unavailable"
        print(json.dumps({"release_verdict": "HOLD", "error": code}), file=sys.stderr)
        return 2
    print(json.dumps(report, sort_keys=True, indent=2))
    return 0 if report["comparison"] == "identical_snapshot" else 3


if __name__ == "__main__":
    raise SystemExit(main())
